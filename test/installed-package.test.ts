import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const { name, mcpName, version } = JSON.parse(readFileSync('package.json', 'utf8')) as {
  name: string;
  mcpName: string;
  version: string;
};
const pkg = { name, mcpName, version };

function guard(...args: string[]) {
  const result = spawnSync(process.execPath, ['scripts/server-json-guard.mjs', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return result;
}

function installation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'x-mcp-installed-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, 'sample package');
  const compiled = join(dir, 'build', 'src', 'mcp');
  mkdirSync(compiled, { recursive: true });
  const metadata = join(dir, 'package.json');
  const runtime = join(compiled, 'server.js');
  const writeRuntime = (version: string) =>
    writeFileSync(
      runtime,
      `throw new Error('unexpected import');\r\nexport const SERVER_VERSION = "${version}";\r\n`,
    );
  writeFileSync(metadata, JSON.stringify(pkg));
  writeRuntime(pkg.version);
  return { dir, metadata, runtime, writeRuntime };
}

test('the optional installed check reads metadata and the compiled declaration only', (t) => {
  const { dir } = installation(t);
  const local = guard();
  assert.equal(local.status, 0, local.stderr);
  assert.doesNotMatch(local.stdout, /installed package and compiled server checked/);
  const checked = guard('--installed', dir);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /installed package and compiled server checked/);
});

test('a stale installed package or stale compiled server fails independently', (t) => {
  const { dir, metadata, writeRuntime } = installation(t);
  for (const field of ['name', 'mcpName', 'version']) {
    writeFileSync(metadata, JSON.stringify({ ...pkg, [field]: 'synthetic-mismatch' }));
    const result = guard('--installed', dir);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`installed package ${field} is missing or differs`));
    assert.doesNotMatch(result.stdout + result.stderr, /synthetic-mismatch|PASS/);
  }
  writeFileSync(metadata, JSON.stringify(pkg));
  writeRuntime('synthetic-mismatch');
  const stale = guard('--installed', dir);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /installed package SERVER_VERSION/);
  assert.doesNotMatch(stale.stderr, /synthetic-mismatch/);
});

test('missing files and malformed arguments cannot become a checkout-only pass', (t) => {
  const { dir, metadata, runtime } = installation(t);
  for (const args of [
    ['--installed'],
    ['--installed', ' '],
    ['--other', dir],
    ['--installed', '--other'],
    ['--installed', dir, dir],
  ]) {
    const result = guard(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
    assert.doesNotMatch(result.stdout, /PASS/);
  }
  rmSync(runtime);
  assert.equal(guard('--installed', dir).status, 2);
  writeFileSync(runtime, '// no version declaration\n');
  assert.equal(guard('--installed', dir).status, 1);
  writeFileSync(metadata, 'synthetic unreadable data');
  const bad = guard('--installed', dir);
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stderr, /synthetic unreadable data/);
  assert.ok(!bad.stderr.includes(dir));
});
