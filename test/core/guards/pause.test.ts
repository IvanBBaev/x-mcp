// The kill switch as a write check (docs/07 PAUSE-2, PAUSE-3, PAUSE-5): what it says and how often it
// looks. The file is test/api/pauseflag.test.ts, the whole server test/mcp/pause.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseConfig } from '../../../src/core/config.js';
import { refuseWrite } from '../../../src/core/guards/guard.js';
import { WRITE_GUARDS, buildWriteGuards } from '../../../src/core/guards/index.js';
import { cleanReason, pauseGuard } from '../../../src/core/guards/pause.js';
import type { ReadPause } from '../../../src/core/guards/pause.js';
import { xPostCreate } from '../../../src/tools/posts.js';
import { userContextEnv } from '../../helpers/index.js';

const SINCE = '2026-12-26T10:00:00.000Z';
const config = parseConfig(userContextEnv());

function refuse(readPause: ReadPause) {
  return refuseWrite(
    buildWriteGuards({ config, readPause }, [pauseGuard]),
    xPostCreate,
    {},
    {
      estimate: { class: 'w:post' },
      resolveCache: undefined,
    },
  );
}

/** docs/04 §3: a refusal names no command, setting or file that would lift it. */
const UNLOCK_HINT = /x-mcp|resume|X_MCP_|paused\.json|`/i;

test('PAUSE-2: the refusal says since when, why, and that only the operator lifts it', () => {
  const plain = refuse(() => ({ since: SINCE }));
  assert.equal(plain?.id, 'pause');
  assert.equal(plain.error.kind, 'policy');
  assert.equal(plain.error.retryable, false);
  assert.equal(
    plain.error.message,
    'Refused by the local write check "pause": ' +
      'Writes are paused by the operator since 2026-12-26T10:00:00.000Z. ' +
      'Only the operator can lift the pause. Reads still work. Nothing was sent or charged.',
  );
  const why = refuse(() => ({ since: SINCE, reason: 'too many posts' }));
  assert.match(why?.error.message ?? '', /Reason: "too many posts"\./);
  assert.doesNotMatch(why?.error.message ?? '', UNLOCK_HINT);
});

test('PAUSE-3: a flag that cannot be used refuses the write and says so', () => {
  const refusal = refuse(() => ({ broken: 'EACCES' }));
  assert.equal(refusal?.id, 'pause');
  assert.match(refusal.error.message, /cannot be used \(EACCES\), so writes count as paused/);
  assert.match(refusal.error.message, /Only the operator can lift the pause\./);
  assert.doesNotMatch(refusal.error.message, UNLOCK_HINT);
});

test('PAUSE-5: the flag is read once for every call, never remembered', () => {
  let reads = 0;
  let paused = false;
  const guards = buildWriteGuards(
    {
      config,
      readPause: () => {
        reads += 1;
        return paused ? { since: SINCE } : undefined;
      },
    },
    [pauseGuard],
  );
  assert.equal(reads, 0, 'not read at start');
  const known = { estimate: { class: 'w:post' }, resolveCache: undefined } as const;
  assert.equal(refuseWrite(guards, xPostCreate, {}, known), undefined);
  paused = true;
  assert.equal(refuseWrite(guards, xPostCreate, {}, known)?.id, 'pause');
  paused = false;
  assert.equal(refuseWrite(guards, xPostCreate, {}, known), undefined);
  assert.equal(reads, 3);
});

test('PAUSE-5: the pause is the first check in the list', () => {
  assert.equal(WRITE_GUARDS[0], pauseGuard);
  assert.equal(pauseGuard({ config }), undefined, 'no reader, no check');
});

test('PAUSE-6: a reason is one clean, bounded line, or none', () => {
  assert.equal(cleanReason(undefined), undefined);
  assert.equal(cleanReason(' \n\t '), undefined);
  assert.equal(cleanReason('\u200B\u0000'), undefined);
  assert.equal(cleanReason('  one\r\n two\u2028three\u001B[31m '), 'one two three[31m');
  assert.equal(Array.from(cleanReason('😀'.repeat(300)) ?? '').length, 200);
});
