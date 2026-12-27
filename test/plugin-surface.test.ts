// PLUGIN guard (docs/07-corner-cases.md PLUGIN-1..7): the Claude Code plugin in `plugin/` copies
// the version, the settings surface and the list of write tools, so a release bump or a new
// write tool would leave it stale without a symptom. The rules live in
// scripts/lib/plugin-surface.mjs; scripts/plugin-guard.mjs runs them in `npm run gates`. Here
// they run against the committed files and against broken copies of them.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseConfig } from '../src/core/config.js';
import { isWriteCell } from '../src/core/writerate.js';
import { composeServer } from '../src/mcp/compose.js';

interface Option {
  type: string;
  title: string;
  description: string;
  sensitive?: boolean;
  default?: unknown;
}

interface Server {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface PluginManifest {
  name: string;
  version: string;
  mcpServers: Record<string, Server>;
  userConfig: Record<string, Option>;
  [key: string]: unknown;
}

interface Hook {
  type: string;
  command: string;
  onFailure?: string;
}

interface Hooks {
  hooks: { PreToolUse: { matcher: string; hooks: Hook[] }[] };
}

interface Def {
  name: string;
  policy: string;
}

interface CheckInput {
  actualManifest: unknown;
  actualHooks: unknown;
  expectedManifest: unknown;
  expectedHooks: unknown;
  isCredentialName: (name: string) => boolean;
  registered: string[];
  readme: string;
}

interface PluginLib {
  PLUGIN_DIR: string;
  SERVER_KEY: string;
  CONFIRM_REASON: string;
  callableName(plugin: string, server: string, tool: string): string;
  writeToolNames(defs: readonly Def[]): string[];
  hookCommand(reason?: string): string;
  buildPluginManifest(input: { pkg: unknown; mcpb: unknown }): PluginManifest;
  buildHooks(input: { pluginName: string; writeTools: string[] }): Hooks;
  readmeWords(markdown: string): number;
  firstDifference(actual: unknown, expected: unknown): string | null;
  checkPlugin(input: CheckInput): string[];
}

interface EnvLib {
  isCredentialName: (name: string) => boolean;
}

// From the compiled test (<outDir>/test/) two levels up is the repo root.
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const load = async <T>(file: string): Promise<T> =>
  (await import(pathToFileURL(join(ROOT, 'scripts', 'lib', file)).href)) as T;
const lib = await load<PluginLib>('plugin-surface.mjs');
const { isCredentialName } = await load<EnvLib>('env-surface.mjs');

const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
const json = <T>(file: string): T => JSON.parse(read(file)) as T;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const DIR = lib.PLUGIN_DIR;
const pkg = json<{ name: string; version: string }>('package.json');
const mcpb = json<{ user_config: Record<string, Option> }>('manifest.json');
const manifest = json<PluginManifest>(`${DIR}/.claude-plugin/plugin.json`);
const hooks = json<Hooks>(`${DIR}/hooks/hooks.json`);
const readme = read(`${DIR}/README.md`);

const { registry } = composeServer(
  parseConfig({
    X_MCP_AUTH_MODE: 'app-only',
    X_MCP_BEARER_TOKEN: 'plugin-test-not-a-real-credential',
    X_MCP_AVAILABILITY: 'pilot,premium-user,enterprise',
    X_MCP_POLICY: 'full',
    X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
  }),
);
const defs = registry.all();
const registered = defs.map((def) => def.name);
const writes = lib.writeToolNames(defs);

const expectedManifest = lib.buildPluginManifest({ pkg, mcpb });
const expectedHooks = lib.buildHooks({ pluginName: pkg.name, writeTools: writes });

const check = (over: Partial<CheckInput> = {}): string[] =>
  lib.checkPlugin({
    actualManifest: manifest,
    actualHooks: hooks,
    expectedManifest,
    expectedHooks,
    isCredentialName,
    registered,
    readme,
    ...over,
  });

const server = (value: PluginManifest): Server => {
  const entry = value.mcpServers[lib.SERVER_KEY];
  assert.ok(entry, `plugin.json declares no server "${lib.SERVER_KEY}"`);
  return entry;
};

test('PLUGIN-1: the committed plugin passes the guard', () => {
  assert.deepEqual(check(), []);
});

test('PLUGIN-1: plugin.json is package.json and manifest.json, in lockstep', () => {
  assert.equal(lib.firstDifference(manifest, expectedManifest), null);
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(server(manifest).args, ['-y', `${pkg.name}@${pkg.version}`]);
  assert.deepEqual(Object.keys(manifest.userConfig), Object.keys(mcpb.user_config));

  const bumped = clone(expectedManifest);
  bumped.version = '99.0.0';
  server(bumped).args = ['-y', `${pkg.name}@99.0.0`];
  const findings = check({ expectedManifest: bumped });
  assert.equal(findings.length, 1);
  assert.match(findings[0] ?? '', /plugin\.json differs .* first at version/);
});

test('PLUGIN-2: the hook names exactly the write tools of the registry', () => {
  const entry = hooks.hooks.PreToolUse[0];
  assert.ok(entry);
  const prefix = lib.callableName(pkg.name, lib.SERVER_KEY, '');
  assert.equal(prefix, 'mcp__plugin_x-mcp-ai_x__');
  const named = entry.matcher.split('|').map((name) => name.slice(prefix.length));
  const expected = defs.filter((def) => isWriteCell(def.policy)).map((def) => def.name);
  assert.deepEqual(named, expected);
  assert.ok(named.includes('x_post_create') && named.includes('x_dm_send'));
  assert.ok(!named.includes('x_post_get') && !named.includes('x_usage_get'));
  // Letters, digits, `_`, `-` and `|` only: Claude Code compares exact names, no regex.
  assert.match(entry.matcher, /^[A-Za-z0-9_|-]+$/);
});

test('PLUGIN-2: a new write tool or a tool that is gone is drift', () => {
  const more = lib.buildHooks({ pluginName: pkg.name, writeTools: [...writes, 'x_new_write'] });
  assert.match(check({ expectedHooks: more }).join('\n'), /hooks\.json differs/);

  const stale = clone(hooks);
  const entry = stale.hooks.PreToolUse[0];
  assert.ok(entry);
  entry.matcher += `|${lib.callableName(pkg.name, lib.SERVER_KEY, 'x_gone_tool')}`;
  assert.match(check({ actualHooks: stale }).join('\n'), /names .*x_gone_tool, which is no tool/);
});

test('PLUGIN-3: the hook prints an ask decision and fails closed', () => {
  const entry = hooks.hooks.PreToolUse[0];
  assert.ok(entry);
  assert.equal(entry.hooks.length, 1);
  const hook = entry.hooks[0];
  assert.ok(hook);
  assert.equal(hook.type, 'command');
  assert.equal(hook.onFailure, 'block');
  // One single-quoted literal: nothing for a shell to expand, no file, no variable.
  const quoted = /^echo '([^'$`\\]*)'$/.exec(hook.command);
  assert.ok(quoted, 'the command is echo of one single-quoted literal');
  const decision = JSON.parse(quoted[1] ?? '') as {
    hookSpecificOutput: Record<string, string>;
  };
  assert.deepEqual(decision, {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: lib.CONFIRM_REASON,
    },
  });

  const open = clone(hooks);
  const hook2 = open.hooks.PreToolUse[0]?.hooks[0];
  assert.ok(hook2);
  delete hook2.onFailure;
  assert.match(check({ actualHooks: open }).join('\n'), /onFailure: "block"/);
});

test('PLUGIN-3: the hook command prints the same decision through a shell', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX shell only; PowerShell reads the same single-quoted literal');
    return;
  }
  const command = hooks.hooks.PreToolUse[0]?.hooks[0]?.command ?? '';
  const run = spawnSync('sh', ['-c', command], { input: '{"tool_name":"x"}', encoding: 'utf8' });
  assert.equal(run.status, 0);
  const out = JSON.parse(run.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(out.hookSpecificOutput.permissionDecision, 'ask');
});

test('PLUGIN-4: credentials go only through sensitive options', () => {
  const env = server(manifest).env;
  assert.ok(Object.keys(env).length > 0);
  for (const [name, value] of Object.entries(env)) {
    const ref = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(value);
    assert.ok(ref, `${name} is one user_config reference`);
    const option = manifest.userConfig[ref[1] ?? ''];
    assert.ok(option, `${name} feeds a declared option`);
    if (isCredentialName(name)) assert.equal(option.sensitive, true, `${name} is sensitive`);
  }
  assert.equal(manifest.userConfig.client_secret?.sensitive, true);
  assert.equal(manifest.userConfig.bearer_token?.sensitive, true);

  const literal = clone(manifest);
  server(literal).env.X_MCP_BEARER_TOKEN = 'AAAA-pasted-value';
  assert.match(check({ actualManifest: literal }).join('\n'), /X_MCP_BEARER_TOKEN must be one/);

  const unmarked = clone(manifest);
  const secret = unmarked.userConfig.client_secret;
  assert.ok(secret);
  delete secret.sensitive;
  assert.match(
    check({ actualManifest: unmarked }).join('\n'),
    /client_secret feeds the credential X_MCP_CLIENT_SECRET but is not sensitive/,
  );
});

test('PLUGIN-5: the npx package is pinned to the exact release', () => {
  for (const [pin, message] of [
    [`${pkg.name}@^${pkg.version}`, /not pinned to an exact version/],
    [`${pkg.name}@latest`, /not pinned to an exact version/],
    [`${pkg.name}`, /not pinned to an exact version/],
    [`${pkg.name}@0.0.1`, /is not x-mcp-ai@/],
  ] as const) {
    const copy = clone(manifest);
    server(copy).args = ['-y', pin];
    assert.match(check({ actualManifest: copy }).join('\n'), message, pin);
  }
  const extra = clone(manifest);
  server(extra).args = ['-y', '--registry=https://example.invalid', `${pkg.name}@${pkg.version}`];
  assert.match(check({ actualManifest: extra }).join('\n'), /must start as `npx -y/);
});

test('PLUGIN-6: an option nobody uses, or a reference to none, is drift', () => {
  const orphan = clone(manifest);
  orphan.userConfig.unused = { type: 'string', title: 't', description: 'd', default: '' };
  assert.match(check({ actualManifest: orphan }).join('\n'), /userConfig\.unused is declared/);

  const dangling = clone(manifest);
  server(dangling).env.X_MCP_POLICY = '${user_config.nope}';
  assert.match(check({ actualManifest: dangling }).join('\n'), /undeclared userConfig\.nope/);
});

test('PLUGIN-7: the folder meets the directory rules the repo can check', () => {
  assert.ok(lib.readmeWords(readme) >= 40);
  assert.equal(lib.readmeWords('a b c\n```sh\n' + 'word '.repeat(50) + '\n```\n'), 3);
  assert.match(check({ readme: 'Too short.' }).join('\n'), /at least 40 words/);

  const base = join(ROOT, DIR);
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      const rel = relative(base, full);
      assert.ok(!stat.isSymbolicLink(), `${rel} is a symbolic link`);
      assert.ok(!['.npmrc', '.DS_Store', 'node_modules'].includes(name), `${rel} is not allowed`);
      if (stat.isDirectory()) walk(full);
      else {
        assert.ok(stat.size < 256 * 1024, `${rel} is under 256 KiB`);
        files.push(rel.split('\\').join('/'));
      }
    }
  };
  walk(base);
  assert.deepEqual(files.sort(), ['.claude-plugin/plugin.json', 'README.md', 'hooks/hooks.json']);
  assert.match(manifest.name, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
});
