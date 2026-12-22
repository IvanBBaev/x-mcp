// api/auditlog — the append-only JSONL AuditSink behind the Q16 write audit (docs/07 §22
// AUDIT-5/6/7). Real files in a private temp dir, plus an injected fs for the failures.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createFileAuditSink, formatAuditLine } from '../../src/api/auditlog.js';
import type { AuditFs } from '../../src/api/auditlog.js';
import type { AuditEvent } from '../../src/core/audit.js';

const tmpRoot = mkdtempSync(join(tmpdir(), 'x-mcp-auditlog-test-'));
let seq = 0;
const freshPath = (): string => join(tmpRoot, `case-${++seq}`, 'audit.jsonl');

test.after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const NOON = Date.UTC(2026, 10, 28, 12);
const EVENT: AuditEvent = {
  tool: 'x_post_create',
  cell: 'write:content',
  outcome: 'ok',
  cost_usd: 0.015,
  result: { id: '1800000000000000000' },
};

function lines(path: string): Record<string, unknown>[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

test('formatAuditLine puts the timestamp first and the profile and pid last', () => {
  assert.equal(
    formatAuditLine(EVENT, '2026-11-28T12:00:00.000Z', 'work', 42),
    '{"ts":"2026-11-28T12:00:00.000Z","tool":"x_post_create","cell":"write:content",' +
      '"outcome":"ok","cost_usd":0.015,"result":{"id":"1800000000000000000"},' +
      '"profile":"work","pid":42}',
  );
  assert.doesNotMatch(formatAuditLine(EVENT, 't', undefined, 1), /profile/);
});

test('AUDIT-5: each event appends one JSON line to a 0600 file in a 0700 directory', () => {
  const path = freshPath();
  const sink = createFileAuditSink(path, {
    now: () => NOON,
    profile: 'work',
    pid: 7,
    warn: () => assert.fail('no warning expected'),
  });
  sink.record(EVENT);
  sink.record({ ...EVENT, outcome: 'refused', error: 'policy', cost_usd: 0 });
  const got = lines(path);
  assert.equal(got.length, 2);
  assert.deepEqual(got[0], {
    ts: '2026-11-28T12:00:00.000Z',
    ...EVENT,
    profile: 'work',
    pid: 7,
  });
  assert.equal(got[1]?.['outcome'], 'refused');
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
  }
});

test('AUDIT-5: two sinks (two processes) on one file interleave whole lines, none lost', () => {
  const path = freshPath();
  const opts = { now: () => NOON, warn: () => assert.fail('no warning expected') };
  const a = createFileAuditSink(path, { ...opts, pid: 1 });
  const b = createFileAuditSink(path, { ...opts, pid: 2 });
  for (let i = 0; i < 20; i += 1) {
    a.record(EVENT);
    b.record(EVENT);
  }
  const got = lines(path);
  assert.equal(got.length, 40);
  assert.equal(got.filter((l) => l['pid'] === 1).length, 20);
});

test('AUDIT-5: an existing file is appended to, never truncated', () => {
  const path = freshPath();
  const sink = createFileAuditSink(path, { now: () => NOON, warn: () => undefined });
  sink.record(EVENT);
  const again = createFileAuditSink(path, { now: () => NOON, warn: () => undefined });
  again.record(EVENT);
  assert.equal(lines(path).length, 2);
});

test(
  'AUDIT-7: the sink never writes through a symlink',
  { skip: process.platform === 'win32' },
  () => {
    const path = freshPath();
    const sink = createFileAuditSink(path, { now: () => NOON, warn: () => undefined });
    sink.record(EVENT); // creates the directory
    const target = join(tmpRoot, `target-${seq}.txt`);
    writeFileSync(target, '');
    const link = join(path, '..', 'link.jsonl');
    symlinkSync(target, link);
    const warnings: string[] = [];
    createFileAuditSink(link, { now: () => NOON, warn: (m) => warnings.push(m) }).record(EVENT);
    assert.equal(readFileSync(target, 'utf8'), '');
    assert.equal(warnings.length, 1);
  },
);

test('AUDIT-6: a directory removed after the first event is re-created for the next one', () => {
  const path = freshPath();
  const warnings: string[] = [];
  const sink = createFileAuditSink(path, { now: () => NOON, warn: (m) => warnings.push(m) });
  sink.record(EVENT);
  rmSync(dirname(path), { recursive: true, force: true });
  sink.record(EVENT);
  assert.equal(lines(path).length, 1);
  assert.deepEqual(warnings, []);
});

test('AUDIT-6: a failing write never throws, warns once by error code, and keeps trying', () => {
  let fail = true;
  let writes = 0;
  const fs: AuditFs = {
    mkdirSync: () => undefined,
    openSync: () => {
      if (fail) throw Object.assign(new Error('/secret/path: no space'), { code: 'ENOSPC' });
      return 3;
    },
    writeSync: (_fd, data) => {
      writes += 1;
      return data.length;
    },
    closeSync: () => undefined,
  };
  const warnings: string[] = [];
  const sink = createFileAuditSink('/secret/path/audit.jsonl', {
    now: () => NOON,
    warn: (m) => warnings.push(m),
    fs,
  });
  sink.record(EVENT);
  sink.record(EVENT);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /X_MCP_AUDIT_FILE \(ENOSPC\)/);
  assert.doesNotMatch(warnings[0] ?? '', /secret/);
  fail = false;
  sink.record(EVENT);
  assert.equal(writes, 1);
  assert.equal(warnings.length, 1);
});

test('AUDIT-6: a throwing warn channel and an odd error code do not escape either', () => {
  const fs: AuditFs = {
    ...nodeFs,
    mkdirSync: () => {
      throw Object.assign(new Error('x'), { code: 'weird code with spaces' });
    },
  };
  const warnings: string[] = [];
  createFileAuditSink(freshPath(), {
    now: () => NOON,
    warn: (m) => warnings.push(m),
    fs,
  }).record(EVENT);
  assert.match(warnings[0] ?? '', /\(unknown error\)/);
  const loud = createFileAuditSink(freshPath(), {
    now: () => NOON,
    warn: () => {
      throw new Error('stderr closed');
    },
    fs,
  });
  assert.doesNotThrow(() => loud.record(EVENT));
});
