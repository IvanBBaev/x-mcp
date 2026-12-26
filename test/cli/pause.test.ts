// CLI `pause` / `resume` (docs/07 PAUSE-1, PAUSE-6, PAUSE-7): the output and exit codes over a fake
// flag, then the built binary against a temporary directory.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readPauseFlag } from '../../src/api/pauseflag.js';
import { createPauseCli, createResumeCli } from '../../src/cli/pause.js';
import type { BrokenPause, Pause } from '../../src/core/guards/pause.js';

const NOW = Date.UTC(2026, 11, 26, 10);
const SINCE = '2026-12-26T10:00:00.000Z';

function harness(initial?: Pause | BrokenPause, fail = false) {
  let state = initial;
  let now = NOW;
  const out: string[] = [];
  const err: string[] = [];
  const check = (): void => {
    if (fail) throw new Error('EROFS');
  };
  const deps = {
    file: '/state/paused.json',
    read: () => state,
    write: (pause: Pause) => {
      check();
      state = pause;
    },
    remove: () => {
      check();
      const there = state !== undefined;
      state = undefined;
      return there;
    },
    clock: { now: () => now },
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
  };
  const take = (lines: string[]): string => lines.splice(0).join('\n');
  return {
    pause: createPauseCli(deps),
    resume: createResumeCli(deps),
    state: () => state,
    later: () => (now += 60_000),
    out: () => take(out),
    err: () => take(err),
  };
}

test('PAUSE-1: pause and resume are idempotent and say what they did', () => {
  const h = harness();
  assert.equal(h.resume([]), 0);
  assert.match(h.out(), /were not paused/);
  assert.equal(h.pause([]), 0);
  assert.match(h.out(), /^Writes are paused since 2026-12-26T10:00:00\.000Z\.\nFlag: \/state\//);
  h.later();
  assert.equal(h.pause([]), 0);
  assert.match(h.out(), /already paused since 2026-12-26T10:00:00\.000Z/);
  assert.equal(h.pause(['--reason', 'why\nnot']), 0);
  assert.match(h.out(), /the reason is updated\. Reason: "why not"\./);
  assert.deepEqual(h.state(), { since: SINCE, reason: 'why not' }, 'the start time stays');
  assert.equal(h.pause([]), 0);
  assert.deepEqual(h.state(), { since: SINCE, reason: 'why not' }, 'and so does the reason');
  h.out();
  assert.equal(h.resume([]), 0);
  assert.match(h.out(), /^Writes are resumed\./);
  assert.equal(h.state(), undefined);
  assert.equal(h.err(), '');
});

test('PAUSE-6: a bad command line changes nothing and exits 1', () => {
  const h = harness();
  for (const args of [['--reason'], ['--why', 'x'], ['--reason', 'too', 'many'], ['now']]) {
    assert.equal(h.pause(args), 1, args.join(' '));
    assert.match(h.err(), /usage: x-mcp-ai pause .*Nothing was changed/);
  }
  assert.equal(h.state(), undefined);
  assert.equal(h.pause(['--reason', ' ']), 0, 'a blank reason is no reason');
  assert.deepEqual(h.state(), { since: SINCE });
  assert.equal(h.resume(['--now']), 1);
  assert.match(h.err(), /usage: x-mcp-ai resume/);
  assert.deepEqual(h.state(), { since: SINCE });
});

test('PAUSE-7: a failure exits 1 and says whether writes are paused', () => {
  const clear = harness(undefined, true);
  assert.equal(clear.pause([]), 1);
  assert.match(clear.err(), /EROFS\nWrites are NOT paused\./);
  const broken = harness({ broken: 'malformed' }, true);
  assert.equal(broken.pause([]), 1);
  assert.match(broken.err(), /writes stay paused/);
  assert.equal(broken.resume([]), 1);
  assert.match(broken.err(), /EROFS\nWrites stay paused\./);
  assert.equal(broken.out(), '');
});

test('PAUSE-7: pause repairs a broken flag', () => {
  const h = harness({ broken: 'malformed' });
  assert.equal(h.pause([]), 0);
  assert.deepEqual(h.state(), { since: SINCE });
});

test('PAUSE-7: the built commands work with a broken configuration', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'x-mcp-pause-cli-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const entry = fileURLToPath(new URL('../../src/index.js', import.meta.url));
  const file = join(dir, 'paused.json');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [entry, ...args], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        X_MCP_SPEND_LEDGER_FILE: join(dir, 'spend.jsonl'),
        X_MCP_POLICY: 'no-such-preset',
      },
    });
  const paused = run('pause', '--reason', 'testing');
  assert.equal(paused.status, 0, paused.stderr);
  assert.ok(paused.stdout.includes(`Flag: ${file}`));
  const state = readPauseFlag(file);
  assert.ok(state !== undefined && 'reason' in state && state.reason === 'testing');
  writeFileSync(file, 'damaged');
  assert.equal(run('resume').status, 0);
  assert.ok(!existsSync(file));
  if (process.platform !== 'win32') {
    chmodSync(dir, 0o777);
    const refused = run('pause');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /chmod 700[^]*NOT paused/);
  }
});
