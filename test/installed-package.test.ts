import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const { name, mcpName, version } = JSON.parse(readFileSync('package.json', 'utf8')) as {
  name: string;
  mcpName: string;
  version: string;
};
const pkg = { name, mcpName, version, type: 'module', bin: { [name]: 'bin/x-mcp-ai.cjs' } };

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
  const launcher = join(dir, 'bin', 'x-mcp-ai.cjs');
  const entry = join(dir, 'build', 'src', 'index.js');
  const runtime = join(compiled, 'server.js');
  mkdirSync(join(dir, 'bin'));
  for (const path of [launcher, entry]) writeFileSync(path, "throw new Error('never load me');\n");
  const writeRuntime = (version: string) =>
    writeFileSync(
      runtime,
      `throw new Error('unexpected import');\r\nexport const SERVER_VERSION = "${version}";\r\n`,
    );
  writeFileSync(metadata, JSON.stringify(pkg));
  writeRuntime(pkg.version);
  return { dir, metadata, launcher, entry, runtime, writeRuntime };
}

test('the optional installed check inspects the package without loading it', (t) => {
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

test('matching version numbers cannot hide an incomplete installed command', (t) => {
  const { dir, entry, launcher, metadata } = installation(t);
  const check = () => guard('--installed', dir);
  for (const bin of ['bin/x-mcp-ai.cjs', { [pkg.name]: './bin/x-mcp-ai.cjs' }]) {
    writeFileSync(metadata, JSON.stringify({ ...pkg, bin }));
    assert.equal(check().status, 0);
  }
  for (const bin of [null, 1, { wrong: 'bin/x-mcp-ai.cjs' }, { [pkg.name]: '../unexpected' }]) {
    writeFileSync(metadata, JSON.stringify({ ...pkg, bin }));
    const result = check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /installed package bin/);
    assert.doesNotMatch(result.stdout + result.stderr, /unexpected|PASS/);
  }
  writeFileSync(metadata, JSON.stringify({ ...pkg, type: 'commonjs' }));
  assert.match(check().stderr, /installed package type/);
  writeFileSync(metadata, JSON.stringify(pkg));
  rmSync(launcher);
  writeFileSync(entry, '');
  const partial = check();
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /bin\/x-mcp-ai\.cjs/);
  assert.match(partial.stderr, /build\/src\/index\.js/);
  assert.ok(!partial.stderr.includes(dir));
});

test('two compiled declarations cannot confirm one running version', (t) => {
  const { dir, runtime } = installation(t);
  const declaration = `export const SERVER_VERSION = '${pkg.version}';\n`;
  writeFileSync(runtime, declaration.repeat(2));
  const result = guard('--installed', dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /installed package SERVER_VERSION/);
});

test('only an exported constant can confirm the installed version', (t) => {
  const { dir, runtime } = installation(t);
  const example = `export const SERVER_VERSION = '${pkg.version}';`;
  for (const source of [
    `/*\n${example}\n*/\nexport const SERVER_VERSION='stale';`,
    `const sample = \`\n${example}\n\`;`,
    `/*\n${example}\n*/\nconst SERVER_VERSION = '${pkg.version}';`,
    `export let SERVER_VERSION = '${pkg.version}';`,
    'export const SERVER_VERSION = getVersion();',
    `${example}\nconst broken = ;`,
  ]) {
    writeFileSync(runtime, source);
    const result = guard('--installed', dir);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /installed package SERVER_VERSION/);
    assert.doesNotMatch(result.stdout + result.stderr, /PASS|stale|broken|getVersion/);
  }
  writeFileSync(runtime, `/*\n${example}\n*/\nexport const SERVER_VERSION='${pkg.version}';`);
  assert.equal(guard('--installed', dir).status, 0);
});

test('the installed root follows POSIX parent components before joining package files', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX path semantics');
  const { dir } = installation(t);
  const link = join(dir, 'linked');
  symlinkSync(join(dir, 'build', 'src'), link, 'dir');
  for (const requested of [`${dir}/missing/..`, `${link}/..`]) {
    const result = guard('--installed', requested);
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /PASS|sample package/);
  }
  const alias = join(dir, '..', 'workspace-link');
  symlinkSync(dir, alias, 'dir');
  assert.equal(guard('--installed', alias).status, 0);
});

test('an installed entry point must be present in the package', (t) => {
  const { dir, entry, runtime } = installation(t);
  rmSync(entry);
  mkdirSync(entry);
  const folder = guard('--installed', dir);
  assert.equal(folder.status, 1);
  assert.match(folder.stderr, /build\/src\/index\.js/);
  if (process.platform !== 'win32') {
    rmSync(entry, { recursive: true });
    symlinkSync(runtime, entry);
    const linked = guard('--installed', dir);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /build\/src\/index\.js/);
  }
});
