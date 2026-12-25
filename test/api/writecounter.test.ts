// api/writecounter — the append-only JSONL WriteCountStore behind the Q19 write-rate guard
// (docs/07 §23 WRATE-5/7). The shared append/fold mechanics (api/jsonltail) are exercised in
// depth by test/api/spendledger.test.ts; this file covers the codec and a real-file run of
// two guards sharing one counter.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createFileWriteCountStore, parseWriteCountLine } from '../../src/api/writecounter.js';
import { XError } from '../../src/core/errors.js';
import { createWriteRateGuard, parseWriteLimits } from '../../src/core/writerate.js';
import type { WriteLimit } from '../../src/core/writerate.js';

import { fakeClock } from '../helpers/index.js';

const tmpRoot = mkdtempSync(join(tmpdir(), 'x-mcp-writecounter-test-'));
let seq = 0;
const freshPath = (): string => join(tmpRoot, `case-${++seq}`, 'write-counter.jsonl');

test.after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const NOON = Date.UTC(2026, 10, 29, 12);

function limits(spec: string): WriteLimit[] {
  const parsed = parseWriteLimits(spec);
  assert.ok('limits' in parsed);
  return parsed.limits;
}

test('parseWriteCountLine accepts only {t,c,n} with a write cell and a whole non-zero n', () => {
  assert.deepEqual(parseWriteCountLine('{"t":1,"c":"write:dm","n":1}'), {
    at: 1,
    cell: 'write:dm',
    n: 1,
  });
  assert.deepEqual(parseWriteCountLine('{"t":1,"c":"destructive:content","n":-1,"x":0}'), {
    at: 1,
    cell: 'destructive:content',
    n: -1,
  });
  // WRATE-10: a thread writes its post count in one line.
  assert.equal(parseWriteCountLine('{"t":1,"c":"write:content","n":25}')?.n, 25);
  assert.equal(parseWriteCountLine('{"t":1,"c":"write:content","n":-24}')?.n, -24);
  for (const bad of [
    '',
    'nope',
    '[]',
    '{"t":"1","c":"write:dm","n":1}',
    '{"t":1e999,"c":"write:dm","n":1}',
    // Outside the Date range: would throw in toISOString() mid-fold (WRATE-5).
    '{"t":-1e17,"c":"write:dm","n":1}',
    '{"t":8640000000000001,"c":"write:dm","n":1}',
    '{"t":1,"c":"read:dm","n":1}',
    '{"t":1,"c":"write:anything","n":1}',
    '{"t":1,"c":7,"n":1}',
    '{"t":1,"c":"write:dm","n":0}',
    '{"t":1,"c":"write:dm","n":1.5}',
    '{"t":1,"c":"write:dm","n":"3"}',
    '{"t":1,"c":"write:dm","n":1001}',
    '{"t":1,"c":"write:dm","n":-1001}',
    '{"t":1,"c":"write:dm"}',
  ]) {
    assert.equal(parseWriteCountLine(bad), undefined, bad);
  }
});

test('WRATE-5: append writes one {t,c,n} line per entry into a 0600 file', () => {
  const path = freshPath();
  const store = createFileWriteCountStore(path);
  assert.deepEqual(store.readNew(), { reset: false, entries: [] });
  store.append({ at: NOON, cell: 'write:content', n: 1 });
  store.append({ at: NOON, cell: 'write:content', n: -1 });
  assert.equal(
    readFileSync(path, 'utf8'),
    `{"t":${NOON},"c":"write:content","n":1}\n{"t":${NOON},"c":"write:content","n":-1}\n`,
  );
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('WRATE-5: two guards over one real file share the cap across restarts', () => {
  const path = freshPath();
  const clock = fakeClock(NOON);
  const make = () =>
    createWriteRateGuard({
      store: createFileWriteCountStore(path),
      clock,
      limits: limits('total=3/h'),
    });
  const a = make();
  const b = make();
  a.reserve('write:content');
  b.reserve('write:dm');
  a.reserve('write:engagement');
  assert.throws(
    () => b.reserve('write:content'),
    (err: unknown) => XError.is(err) && err.kind === 'rate-limit',
  );
  // A restart (fresh guard, fresh store) folds the file and stays refused.
  const restarted = make();
  assert.equal(restarted.snapshot().hour.total, 3);
  assert.throws(() => restarted.reserve('write:content'));
  // Next hour: a fresh window.
  clock.set(NOON + 3_600_000);
  assert.ok(restarted.reserve('write:content') !== undefined);
});

test('WRATE-5: malformed and foreign lines in the file are skipped, the rest counts', () => {
  const path = freshPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    [
      `{"t":${NOON},"c":"write:dm","n":1}`,
      'garbage',
      `{"t":${NOON},"c":"read:dm","n":1}`,
      `{"t":${NOON},"u":0.5}`,
      '{"t":-1e17,"c":"write:dm","n":1}',
      `{"t":${NOON},"c":"write:dm","n":1}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const guard = createWriteRateGuard({
    store: createFileWriteCountStore(path),
    clock: fakeClock(NOON),
    limits: [],
  });
  assert.deepEqual(guard.snapshot().hour.by_cell, { 'write:dm': 2 });
});
