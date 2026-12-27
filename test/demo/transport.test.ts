// The demo transport, its data and its place in the source tree (docs/07 DEMO-3, DEMO-5).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { XError } from '../../src/core/errors.js';
import * as data from '../../src/demo/data.js';
import { createDemoTransport } from '../../src/demo/transport.js';

const DEMO_DIR = fileURLToPath(new URL('../../src/demo/', import.meta.url));

test('DEMO-3: the demo code has no way to the network, the disk or a token', () => {
  const files = readdirSync(DEMO_DIR).filter((file) => file.endsWith('.js'));
  assert.ok(files.includes('transport.js'));
  for (const file of files) {
    const source = readFileSync(join(DEMO_DIR, file), 'utf8');
    const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)];
    for (const [, target] of imports) {
      assert.match(target ?? '', /^(?:\.\/|\.\.\/core\/errors\.js$)/, `${file} imports ${target}`);
    }
    assert.doesNotMatch(source, /\bfetch\s*\(|process\.|globalThis/, file);
  }
});

test('DEMO-5: no demo handle, id or text can name something real', () => {
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /https?:|t\.co|twimg|@\w/, 'no link, no media, no mention');
  for (const user of data.DEMO_USERS) {
    assert.ok((user.username ?? '').length > 15, 'longer than X allows a handle to be');
  }
  const ids = [...text.matchAll(/"(?:id|[a-z_]+_id)":"([^"]+)"/g)].flatMap(([, id]) =>
    (id ?? '').split('-'),
  );
  assert.ok(ids.length > 10);
  for (const id of ids) assert.ok(BigInt(id) > 2n ** 63n - 1n, `${id} is above every X id`);
});

test('DEMO-5: a request without a canned answer is a typed "not available", not an outage', async () => {
  await assert.rejects(
    async () => createDemoTransport().send({ method: 'GET', path: '/2/never' } as never),
    (err) => {
      assert.ok(XError.is(err));
      assert.equal(err.kind, 'validation');
      assert.equal(err.retryable, false);
      assert.match(err.message, /not available in demo mode: .*Nothing was sent to X/);
      return true;
    },
  );
});

test('DEMO-3: a cancelled call stays cancelled', async () => {
  const signal = AbortSignal.abort(new Error('cancelled by the client'));
  await assert.rejects(async () =>
    createDemoTransport().send({ method: 'GET', path: '/2/users/me', signal } as never),
  );
});
