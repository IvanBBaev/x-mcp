// The pause flag file (docs/07 PAUSE-1, PAUSE-3, PAUSE-4) on a real temporary directory.

import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readPauseFlag, removePauseFlag, writePauseFlag } from '../../src/api/pauseflag.js';

const SINCE = '2026-12-26T10:00:00.000Z';
const WIN32 = process.platform === 'win32';
/** Root ignores permission bits. */
const NO_PERMS = WIN32 || process.getuid?.() === 0;

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'x-mcp-pause-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('PAUSE-1: the flag round-trips; the directory is 0700 and the file 0600', (t) => {
  const dir = join(tempDir(t), 'new', 'x-mcp');
  const file = join(dir, 'paused.json');
  assert.equal(readPauseFlag(file), undefined, 'no directory, not paused');
  writePauseFlag(file, { since: SINCE, reason: 'too many posts' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    since: SINCE,
    reason: 'too many posts',
  });
  assert.deepEqual(readPauseFlag(file), { since: SINCE, reason: 'too many posts' });
  if (!WIN32) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  writePauseFlag(file, { since: SINCE });
  assert.deepEqual(readPauseFlag(file), { since: SINCE });
  assert.deepEqual(readdirSync(dir), ['paused.json'], 'no temporary file is left');
  assert.equal(removePauseFlag(file), true);
  assert.equal(removePauseFlag(file), false);
  assert.equal(readPauseFlag(file), undefined);
});

test('PAUSE-3: a flag with unusable content is broken, not absent', (t) => {
  const file = join(tempDir(t), 'paused.json');
  const cases: readonly (readonly [string, string])[] = [
    ['', 'malformed'],
    ['{"since":', 'malformed'],
    ['null', 'malformed'],
    ['[]', 'malformed'],
    ['{}', 'malformed'],
    ['{"since":"yesterday"}', 'malformed'],
    ['{"since":"2026-99-99T10:00:00Z"}', 'malformed'],
    [`{"since":"${SINCE}","reason":7}`, 'malformed'],
    [`{"since":"${SINCE}","reason":"${'a'.repeat(5000)}"}`, 'too large'],
  ];
  for (const [content, broken] of cases) {
    writeFileSync(file, content);
    assert.deepEqual(readPauseFlag(file), { broken }, content.slice(0, 40));
  }
});

test('PAUSE-3: a flag that cannot be read as a file is broken, not absent', async (t) => {
  const dir = tempDir(t);
  const asDirectory = join(dir, 'directory');
  mkdirSync(asDirectory);
  assert.ok('broken' in (readPauseFlag(asDirectory) ?? {}));
  writeFileSync(join(dir, 'plain'), '');
  assert.ok(WIN32 || 'broken' in (readPauseFlag(join(dir, 'plain', 'paused.json')) ?? {}));

  await t.test('symlink, dangling or not', { skip: WIN32 }, () => {
    const target = join(dir, 'target');
    const link = join(dir, 'link');
    symlinkSync(target, link);
    assert.deepEqual(readPauseFlag(link), { broken: 'ELOOP' });
    writePauseFlag(target, { since: SINCE });
    assert.deepEqual(readPauseFlag(link), { broken: 'ELOOP' });
  });
  await t.test('FIFO: answers at once', { skip: WIN32 }, () => {
    const fifo = join(dir, 'fifo');
    execFileSync('mkfifo', [fifo]);
    assert.deepEqual(readPauseFlag(fifo), { broken: 'not a regular file' });
  });
  await t.test('no permission', { skip: NO_PERMS }, () => {
    const file = join(dir, 'locked');
    writePauseFlag(file, { since: SINCE });
    chmodSync(file, 0o000);
    assert.deepEqual(readPauseFlag(file), { broken: 'EACCES' });
  });
});

test('PAUSE-3: a reason edited into the file by hand is cleaned on the way in', (t) => {
  const file = join(tempDir(t), 'paused.json');
  const reason = `a\u0007\n\u202Eb ${'c'.repeat(500)}`;
  writeFileSync(file, JSON.stringify({ since: SINCE, reason }));
  const state = readPauseFlag(file);
  assert.ok(state !== undefined && 'reason' in state && state.reason !== undefined);
  assert.match(state.reason, /^a b c+…\[truncated\]$/);
  assert.equal(Array.from(state.reason).length, 200);
});

test('PAUSE-4: no write through a shared directory or a symlink', { skip: WIN32 }, (t) => {
  const dir = tempDir(t);
  const shared = join(dir, 'shared');
  mkdirSync(shared);
  for (const mode of [0o770, 0o707]) {
    chmodSync(shared, mode);
    assert.throws(() => {
      writePauseFlag(join(shared, 'paused.json'), { since: SINCE });
    }, /writable by group or other .*chmod 700/);
  }
  assert.deepEqual(readdirSync(shared), []);

  const target = join(dir, 'target');
  const link = join(dir, 'paused.json');
  writeFileSync(target, 'mine');
  symlinkSync(target, link);
  assert.throws(() => {
    writePauseFlag(link, { since: SINCE });
  }, /not a regular file/);
  assert.equal(removePauseFlag(link), true, 'resume removes the link');
  assert.equal(readFileSync(target, 'utf8'), 'mine', 'and never touches its target');
});

test('PAUSE-4: a failed write leaves no temporary file', { skip: NO_PERMS }, (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o500);
  assert.throws(() => {
    writePauseFlag(join(dir, 'paused.json'), { since: SINCE });
  }, /EACCES/);
  chmodSync(dir, 0o700);
  assert.deepEqual(readdirSync(dir), []);
  assert.ok(!existsSync(join(dir, 'paused.json')));
});
