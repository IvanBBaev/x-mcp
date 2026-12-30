import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('manifest checks cover every launch option and refuse unimplemented transports', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'x-mcp-manifest-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const dir of ['scripts/lib', 'src/core', 'src/mcp']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const main = 'scripts/server-json-guard.mjs';
  for (const file of [main, 'scripts/lib/env-surface.mjs']) copyFileSync(file, join(root, file));
  const pkg = { name: 'sample', version: '0.0.0', mcpName: 'example.invalid/sample' };
  const entry = {
    version: pkg.version,
    identifier: pkg.name,
    transport: { type: 'stdio' },
    runtimeHint: 'npx',
    registryType: 'npm',
    environmentVariables: [{ name: 'SAMPLE_MODE', description: 'Select a mode.' }],
  };
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(root, 'src/core/config.ts'), "const KNOWN_VARS = new Set(['SAMPLE_MODE']);");
  writeFileSync(join(root, 'src/mcp/server.ts'), `export const SERVER_VERSION = '${pkg.version}';`);
  const manifest = {
    name: pkg.mcpName,
    description: 'Sample',
    version: pkg.version,
    packages: [entry],
  };
  function check(data: unknown) {
    writeFileSync(join(root, 'server.json'), JSON.stringify(data));
    const reply = spawnSync(process.execPath, [main], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(reply.error);
    return reply;
  }
  const ok = check(manifest);
  assert.equal(ok.status, 0, ok.stderr);
  const both = check({ ...manifest, packages: [entry, entry], remotes: [] });
  assert.equal(both.status, 0, both.stderr);
  for (const changed of [
    { version: '0.0.1' },
    { identifier: 'different' },
    { transport: { type: 'streamable-http' } },
    { runtimeHint: 'other' },
    { registryType: 'other' },
    { environmentVariables: {} },
    { environmentVariables: [{ name: 'UNKNOWN', description: 'Unrecognized.' }] },
  ]) {
    const reply = check({ ...manifest, packages: [entry, { ...entry, ...changed }] });
    assert.equal(reply.status, 1, reply.stderr);
    assert.match(reply.stderr, /packages\[1\]/);
    assert.doesNotMatch(reply.stderr + reply.stdout, /TypeError|PASS/);
  }
  for (const data of [
    null,
    { ...manifest, packages: [] },
    { ...manifest, packages: [entry, null] },
    { ...manifest, remotes: [{}] },
    { ...manifest, remotes: {} },
  ]) {
    const reply = check(data);
    assert.equal(reply.status, 1);
    assert.match(reply.stderr, /FAIL/);
  }
  writeFileSync(join(root, 'package.json'), 'null');
  const invalid = check(manifest);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /expected a package.json object/);
});
