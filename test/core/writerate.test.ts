// core/writerate — the persisted write-rate guard (Q19, docs/07 §23 WRATE-*). Driven through
// an in-memory WriteCountStore whose backing "file" several guards can share, so the
// multi-process cases run without touching the disk (the file adapter has its own tests).

import test from 'node:test';
import assert from 'node:assert/strict';

import { XError } from '../../src/core/errors.js';
import {
  createWriteRateGuard,
  dayKey,
  hourKey,
  isWriteCell,
  parseWriteLimits,
  windowEnd,
  WRITE_CELLS,
  writeLimitWarnings,
} from '../../src/core/writerate.js';
import type {
  WriteCountEntry,
  WriteCountStore,
  WriteLimit,
  WriteRateGuard,
} from '../../src/core/writerate.js';

import { fakeClock } from '../helpers/index.js';

/** 2026-11-29T12:30:00Z — mid-hour, mid-day. */
const HALF_PAST_NOON = Date.UTC(2026, 10, 29, 12, 30, 0);

interface MemFile {
  lines: WriteCountEntry[];
  generation: number;
  failRead?: string | undefined;
  failAppend?: string | undefined;
}

function memFile(lines: WriteCountEntry[] = []): MemFile {
  return { lines: [...lines], generation: 0 };
}

/** One process's view of the shared file: its own read offset, like the real adapter. */
function memStore(file: MemFile): WriteCountStore & { appends: number } {
  let offset = 0;
  let generation = file.generation;
  const store = {
    appends: 0,
    readNew() {
      if (file.failRead !== undefined) throw Object.assign(new Error('x'), { code: file.failRead });
      let reset = false;
      if (generation !== file.generation) {
        generation = file.generation;
        offset = 0;
        reset = true;
      }
      const entries = file.lines.slice(offset);
      offset = file.lines.length;
      return { reset, entries };
    },
    append(entry: WriteCountEntry) {
      store.appends += 1;
      if (file.failAppend !== undefined) {
        throw Object.assign(new Error('/secret/path/write-counter.jsonl'), {
          code: file.failAppend,
        });
      }
      file.lines.push(entry);
    },
  };
  return store;
}

function guardOn(
  file: MemFile,
  limits: readonly WriteLimit[],
  at = HALF_PAST_NOON,
): {
  guard: WriteRateGuard;
  store: ReturnType<typeof memStore>;
  clock: ReturnType<typeof fakeClock>;
} {
  const clock = fakeClock(at);
  const store = memStore(file);
  return { guard: createWriteRateGuard({ store, clock, limits }), store, clock };
}

function limits(spec: string): WriteLimit[] {
  const parsed = parseWriteLimits(spec);
  assert.ok('limits' in parsed, JSON.stringify(parsed));
  return parsed.limits;
}

function refusal(fn: () => unknown): XError {
  try {
    fn();
  } catch (err) {
    assert.ok(XError.is(err), 'expected an XError');
    return err;
  }
  assert.fail('expected a refusal');
}

// --- WRATE-1: the limit grammar ---------------------------------------------------------

test('WRATE-1: parseWriteLimits reads total and per-cell caps per hour and per day', () => {
  assert.deepEqual(limits('total=20/h, total=100/d ,write:dm=5/h'), [
    { scope: 'total', window: 'hour', max: 20 },
    { scope: 'total', window: 'day', max: 100 },
    { scope: 'write:dm', window: 'hour', max: 5 },
  ]);
  assert.deepEqual(limits('destructive:content = 3 / d'), [
    { scope: 'destructive:content', window: 'day', max: 3 },
  ]);
});

test('WRATE-1: parseWriteLimits refuses malformed, read-cell, unknown, zero and duplicate entries', () => {
  const cases: [string, RegExp][] = [
    ['', /no entries/],
    [' , ', /no entries/],
    ['total=20', /is not <scope>=<n>\/h/],
    ['total=20/w', /is not <scope>=<n>\/h/],
    ['total=-1/h', /is not <scope>=<n>\/h/],
    ['total=1.5/h', /is not <scope>=<n>\/h/],
    ['read:content=5/h', /scope "read:content" is not "total" or a write cell/],
    ['write:everything=5/h', /scope "write:everything"/],
    ['total=0/h', /positive whole number/],
    ['total=99999999999999999999/d', /positive whole number/],
    ['total=5/h,total=6/h', /sets "total" per hour more than once/],
  ];
  for (const [spec, pattern] of cases) {
    const parsed = parseWriteLimits(spec);
    assert.ok('error' in parsed, spec);
    assert.match(parsed.error, pattern, spec);
  }
});

test('WRATE-1: the write cells are exactly the non-read cells (the Q16 audit set)', () => {
  assert.ok(WRITE_CELLS.length > 0);
  for (const cell of WRITE_CELLS) assert.ok(!cell.startsWith('read:'));
  assert.ok(isWriteCell('write:dm'));
  assert.ok(isWriteCell('destructive:social-graph'));
  assert.ok(!isWriteCell('read:dm'));
});

// --- WRATE-8: never-binding caps warn ---------------------------------------------------

test('WRATE-8: a per-cell cap at or above total, and an hourly cap at or above daily, warn', () => {
  const warnings = writeLimitWarnings(
    limits('total=10/h,write:dm=10/h,total=8/d,write:content=3/d,write:content=2/h'),
  );
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.match(warnings[0] ?? '', /total=10 per hour can never bind before total=8 per day/);
  assert.match(warnings[1] ?? '', /write:dm=10 per hour can never bind before total=10 per hour/);
  assert.deepEqual(writeLimitWarnings(limits('total=5/h,total=50/d,write:dm=2/h')), []);
});

// --- WRATE-2: fixed UTC windows ---------------------------------------------------------

test('WRATE-2: hour and day keys and window ends are UTC calendar boundaries', () => {
  assert.equal(hourKey(HALF_PAST_NOON), '2026-11-29T12');
  assert.equal(dayKey(HALF_PAST_NOON), '2026-11-29');
  assert.equal(windowEnd('hour', HALF_PAST_NOON), Date.UTC(2026, 10, 29, 13));
  assert.equal(windowEnd('day', HALF_PAST_NOON), Date.UTC(2026, 10, 30));
  // Month and year roll-overs.
  const lastHour = Date.UTC(2026, 11, 31, 23, 59, 59);
  assert.equal(windowEnd('hour', lastHour), Date.UTC(2027, 0, 1));
  assert.equal(windowEnd('day', lastHour), Date.UTC(2027, 0, 1));
});

test('WRATE-2: the hourly count resets at the top of the hour, the daily one at UTC midnight', () => {
  const { guard, clock } = guardOn(memFile(), limits('total=2/h,total=3/d'));
  guard.reserve('write:content');
  guard.reserve('write:content');
  refusal(() => guard.reserve('write:content'));
  clock.set(Date.UTC(2026, 10, 29, 13, 0, 0)); // next hour: hourly window fresh
  guard.reserve('write:content');
  const daily = refusal(() => guard.reserve('write:content'));
  assert.match(daily.message, /3 all write calls per UTC day/);
  assert.equal((daily.data as { reset_at: string }).reset_at, '2026-11-30T00:00:00.000Z');
  clock.set(Date.UTC(2026, 10, 30, 0, 0, 0)); // next UTC day
  assert.ok(guard.reserve('write:content') !== undefined);
  const snap = guard.snapshot();
  assert.equal(snap.day.period, '2026-11-30');
  assert.equal(snap.day.total, 1);
});

// --- WRATE-3: the refusal ---------------------------------------------------------------

test('WRATE-3: a reached cap refuses with a typed operator rate-limit naming limit and reset', () => {
  const file = memFile();
  const { guard, store } = guardOn(file, limits('total=10/h,write:dm=2/h'));
  guard.reserve('write:dm');
  guard.reserve('write:dm');
  const appendsBefore = store.appends;
  const err = refusal(() => guard.reserve('write:dm'));
  assert.equal(err.kind, 'rate-limit');
  assert.equal(err.fix, 'operator');
  assert.equal(err.retryable, false, 'an operator cap is not retryable (WRATE-3)');
  assert.deepEqual(err.data, {
    reset_at: '2026-11-29T13:00:00.000Z',
    retry_after_seconds: 1800,
    cell: 'write:dm',
  });
  assert.match(err.message, /allows 2 write:dm write calls per UTC hour/);
  assert.match(err.message, /2 have been made this hour \(2026-11-29T12\)/);
  assert.match(err.message, /resets at 2026-11-29T13:00:00.000Z \(in ~30 min\)/);
  assert.match(err.message, /Nothing was sent or charged/);
  assert.match(err.message, /operator-set limit; cannot be changed from within this session/);
  assert.doesNotMatch(err.message, /X_MCP_/); // SEC-F10: no unlock hint
  assert.equal(store.appends, appendsBefore, 'a refusal counts nothing');
  // Other cells are still under the total cap.
  assert.ok(guard.reserve('write:content') !== undefined);
});

test('WRATE-3: a total cap names no cell; the cap resetting last is the one reported', () => {
  const { guard } = guardOn(memFile(), limits('total=1/h,total=1/d'));
  guard.reserve('write:engagement');
  const err = refusal(() => guard.reserve('write:content'));
  assert.equal((err.data as { cell?: string }).cell, undefined);
  assert.match(err.message, /per UTC day/);
  assert.equal((err.data as { reset_at: string }).reset_at, '2026-11-30T00:00:00.000Z');
});

test('WRATE-3: a cap on one cell does not limit another cell', () => {
  const { guard } = guardOn(memFile(), limits('write:dm=1/h'));
  guard.reserve('write:dm');
  refusal(() => guard.reserve('write:dm'));
  for (let i = 0; i < 5; i += 1) guard.reserve('write:content');
  assert.equal(guard.snapshot().hour.total, 6);
});

// --- WRATE-4: release -------------------------------------------------------------------

test('WRATE-4: release un-counts a slot in the window it was taken, even after the hour ends', () => {
  const { guard, clock } = guardOn(memFile(), limits('total=1/h,total=5/d'));
  const slot = guard.reserve('write:content');
  assert.ok(slot !== undefined);
  clock.advance(45 * 60_000); // now 13:15 — the slot belongs to the 12:00 hour
  guard.release(slot);
  const snap = guard.snapshot();
  assert.equal(snap.day.total, 0);
  assert.equal(snap.hour.total, 0);
  assert.equal(snap.hour.period, '2026-11-29T13');
});

test('WRATE-4: a released slot frees the cap for the next call', () => {
  const { guard } = guardOn(memFile(), limits('total=1/h'));
  const slot = guard.reserve('write:dm');
  assert.ok(slot !== undefined);
  refusal(() => guard.reserve('write:dm'));
  guard.release(slot);
  assert.ok(guard.reserve('write:dm') !== undefined);
});

// --- WRATE-5: shared file across processes ----------------------------------------------

test('WRATE-5: two processes sharing a file count each other and refuse at the shared cap', () => {
  const file = memFile();
  const a = guardOn(file, limits('total=3/h')).guard;
  const b = guardOn(file, limits('total=3/h')).guard;
  a.reserve('write:content');
  b.reserve('write:dm');
  a.reserve('write:content');
  refusal(() => b.reserve('write:content'));
  refusal(() => a.reserve('write:content'));
  const snap = b.snapshot();
  assert.equal(snap.hour.total, 3);
  assert.deepEqual(snap.hour.by_cell, { 'write:content': 2, 'write:dm': 1 });
});

test('WRATE-5: a restart folds the counts already in the file', () => {
  const file = memFile([
    { at: HALF_PAST_NOON - 60_000, cell: 'write:content', n: 1 },
    { at: HALF_PAST_NOON - 50_000, cell: 'write:content', n: 1 },
    { at: HALF_PAST_NOON - 40_000, cell: 'write:content', n: -1 },
    { at: Date.UTC(2026, 10, 28, 23, 0), cell: 'write:content', n: 1 }, // yesterday
  ]);
  const { guard } = guardOn(file, limits('total=2/h'));
  const snap = guard.snapshot();
  assert.equal(snap.hour.total, 1);
  assert.equal(snap.day.total, 1);
  assert.deepEqual(snap.limits, [
    {
      scope: 'total',
      window: 'hour',
      period: '2026-11-29T12',
      limit: 2,
      used: 1,
      remaining: 1,
      resets_at: '2026-11-29T13:00:00.000Z',
    },
  ]);
});

test('WRATE-5: a rotated (reset) file starts the fold from the new contents', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('total=2/h'));
  guard.reserve('write:content');
  guard.reserve('write:content');
  file.lines = [];
  file.generation += 1;
  assert.ok(guard.reserve('write:content') !== undefined);
  assert.equal(guard.snapshot().hour.total, 1);
});

test('WRATE-5: a release whose slot was counted in a since-reset file does not free a write', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('total=1/h'));
  const slot = guard.reserve('write:content');
  assert.ok(slot !== undefined);
  // The operator removes the counter; the call is then refused locally and releases its slot.
  file.lines = [];
  file.generation += 1;
  guard.release(slot);
  assert.equal(guard.snapshot().hour.total, 0);
  // The orphan -1 must not turn the next +1 into a free write.
  assert.ok(guard.reserve('write:content') !== undefined);
  refusal(() => guard.reserve('write:content'));
});

// --- WRATE-6: quote ---------------------------------------------------------------------

test('WRATE-6: quote reports the covering caps without counting, and refuses like reserve', () => {
  const { guard, store } = guardOn(memFile(), limits('total=2/h,write:dm=1/d,write:content=9/h'));
  const reports = guard.quote('write:dm');
  assert.deepEqual(
    reports.map((r) => `${r.scope}/${r.window}:${r.used}/${r.limit}`),
    ['total/hour:0/2', 'write:dm/day:0/1'],
  );
  assert.equal(store.appends, 0);
  guard.reserve('write:dm');
  const err = refusal(() => guard.quote('write:dm'));
  assert.equal((err.data as { cell?: string }).cell, 'write:dm');
  assert.equal(store.appends, 1);
});

// --- WRATE-7: failures ------------------------------------------------------------------

test('WRATE-7: with caps, an unreadable counter fails closed (no path in the message)', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('total=5/h'));
  file.failRead = 'EACCES';
  for (const fn of [() => guard.reserve('write:content'), () => guard.quote('write:content')]) {
    const err = refusal(fn);
    assert.equal(err.kind, 'rate-limit');
    assert.equal(err.retryable, false);
    assert.equal(err.fix, 'operator');
    assert.match(err.message, /counter is unavailable \(EACCES\)/);
    assert.doesNotMatch(err.message, /secret|\//);
  }
});

test('WRATE-7: a store that throws something other than an Error is still a typed refusal', () => {
  for (const thrown of [null, 'boom', {}]) {
    const store: WriteCountStore = {
      ...memStore(memFile()),
      readNew: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
        throw thrown;
      },
    };
    const guard = createWriteRateGuard({
      store,
      clock: fakeClock(HALF_PAST_NOON),
      limits: limits('total=5/h'),
    });
    assert.match(
      refusal(() => guard.reserve('write:content')).message,
      /counter is unavailable \(I\/O error\)/,
    );
  }
});

test('WRATE-7: with caps, an unwritable counter fails closed', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('total=5/h'));
  file.failAppend = 'ENOSPC';
  const err = refusal(() => guard.reserve('write:content'));
  assert.match(err.message, /\(ENOSPC\)/);
  assert.doesNotMatch(err.message, /secret/);
});

test('WRATE-7: without caps (counter only), failures never refuse and nothing is counted', () => {
  const file = memFile();
  const { guard } = guardOn(file, []);
  file.failRead = 'EIO';
  assert.equal(guard.reserve('write:content'), undefined);
  assert.deepEqual(guard.quote('write:content'), []);
  file.failRead = undefined;
  file.failAppend = 'EROFS';
  assert.equal(guard.reserve('write:content'), undefined);
  assert.equal(file.lines.length, 0);
  file.failAppend = undefined;
  assert.ok(guard.reserve('write:content') !== undefined);
  assert.equal(guard.snapshot().hour.total, 1);
  assert.deepEqual(guard.snapshot().limits, []);
});

test('WRATE-7: release never throws, and snapshot reports a failed read in its note', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('total=5/h'));
  const slot = guard.reserve('write:content');
  assert.ok(slot !== undefined);
  file.failAppend = 'EIO';
  file.failRead = 'EIO';
  assert.doesNotThrow(() => guard.release(slot));
  const snap = guard.snapshot();
  assert.match(snap.note ?? '', /unavailable \(EIO\); the counts below are the last ones/);
  assert.equal(snap.hour.total, 1, 'the failed release over-counts: the safe side');
});

test('WRATE-7: an error without a code is reported generically', () => {
  const store: WriteCountStore = {
    readNew: () => {
      throw new Error('/secret/path');
    },
    append: () => undefined,
  };
  const guard = createWriteRateGuard({
    store,
    clock: fakeClock(HALF_PAST_NOON),
    limits: limits('total=1/h'),
  });
  assert.match(refusal(() => guard.reserve('write:dm')).message, /\(I\/O error\)/);
});

test('WRATE-7: a read failure right after the append still returns the slot', () => {
  const file = memFile();
  const clock = fakeClock(HALF_PAST_NOON);
  let reads = 0;
  const inner = memStore(file);
  const store: WriteCountStore = {
    readNew: () => {
      reads += 1;
      if (reads === 2) throw Object.assign(new Error('x'), { code: 'EIO' });
      return inner.readNew();
    },
    append: (e) => inner.append(e),
  };
  const guard = createWriteRateGuard({ store, clock, limits: limits('total=5/h') });
  assert.ok(guard.reserve('write:content') !== undefined);
  assert.equal(guard.snapshot().hour.total, 1);
});

test('WRATE-9: the usage snapshot omits cells with no calls and never reports a negative count', () => {
  const file = memFile([{ at: HALF_PAST_NOON - 1000, cell: 'write:dm', n: -1 }]);
  const { guard } = guardOn(file, limits('total=5/h'));
  const snap = guard.snapshot();
  assert.equal(snap.hour.total, 0);
  assert.deepEqual(snap.hour.by_cell, {});
  assert.equal(snap.limits[0]?.used, 0);
  assert.equal(snap.limits[0]?.remaining, 5);
  assert.equal(snap.note, undefined);
});

test('WRATE-3: a reset hours away reports hours, not minutes', () => {
  const { guard } = guardOn(memFile(), limits('total=1/d'), Date.UTC(2026, 10, 29, 1, 0, 0));
  guard.reserve('write:content');
  assert.match(refusal(() => guard.reserve('write:content')).message, /\(in ~23 h\)/);
});

// --- WRATE-10: a call that makes several writes -----------------------------------------

test('WRATE-10: units are counted together, up to exactly the cap, or not at all', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('write:content=5/h,total=9/d'));
  const slot = guard.reserve('write:content', 3);
  assert.equal(slot?.units, 3);
  const err = refusal(() => guard.reserve('write:content', 3));
  assert.match(err.message, /5 write:content write calls per UTC hour, and 3 have been made/);
  assert.match(err.message, /This call makes 3, and 2 are left\./);
  assert.equal(err.data.reset_at, '2026-11-29T13:00:00.000Z');
  assert.equal(guard.quote('write:content', 2)[0]?.remaining, 2);
  guard.reserve('write:content', 2); // exactly fills the cap
  assert.deepEqual(
    file.lines.map((l) => l.n),
    [3, 2],
  );
});

test('WRATE-10: a call larger than a whole cap is told to shrink, not to wait', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('write:content=4/h,total=6/d'));
  const err = refusal(() => guard.reserve('write:content', 7));
  assert.match(err.message, /makes 7 writes, and the operator allows 4 write:content/);
  assert.match(err.message, /Send fewer posts per call/);
  assert.equal(err.retryable, false);
  assert.equal(err.data.cell, 'write:content');
  assert.equal(err.data.reset_at, undefined);
  const total = refusal(() => guard.reserve('write:dm', 7));
  assert.match(total.message, /makes 7 writes, and the operator allows 6 /);
  assert.equal(total.data.cell, undefined);
  assert.equal(file.lines.length, 0);
});

test('WRATE-10: part of a slot can be handed back; the default is all of it', () => {
  const file = memFile();
  const { guard } = guardOn(file, limits('total=10/h'));
  const slot = guard.reserve('write:content', 4);
  assert.ok(slot);
  guard.release(slot, 1);
  assert.equal(guard.snapshot().hour.total, 3);
  const other = guard.reserve('write:content', 2);
  assert.ok(other);
  guard.release(other);
  assert.equal(guard.snapshot().hour.total, 3);
});
