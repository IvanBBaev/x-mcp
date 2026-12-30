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

import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';

import * as budget from '../src/core/budget.js';
import { parseConfig } from '../src/core/config.js';
import { toolInputSchema } from '../src/mcp/schema.js';
import { isWriteCell } from '../src/core/writerate.js';
import { composeServer } from './helpers/compose.js';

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

interface Skill {
  dir: string;
  text: string | null;
  files: string[];
}

interface SkillFacts {
  tools: Map<string, { costClass: string; ownPrice: number | undefined; write: boolean }>;
}

interface PluginLib {
  PLUGIN_DIR: string;
  SKILLS_DIR: string;
  UNTRUSTED_RULE: string;
  APPROVAL_RULE: string;
  SKILL_MAX_LINES: number;
  skillFacts(input: {
    defs: readonly unknown[];
    costTable: Readonly<Record<string, number>>;
    operationPrices: number[];
    quoted: string[];
  }): SkillFacts;
  checkSkills(input: { skills: Skill[]; facts: SkillFacts }): string[];
  priceRows(body: string): { tool: string; cls: string; amount: number | null }[];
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
    // Every opt-in package too, as scripts/plugin-guard.mjs: their write tools are asked about.
    X_MCP_PACKAGES: 'all',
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
  assert.deepEqual(files.sort(), [
    '.claude-plugin/plugin.json',
    'README.md',
    'hooks/hooks.json',
    ...SKILL_NAMES.map((name) => `${lib.SKILLS_DIR}/${name}/SKILL.md`),
  ]);
  assert.match(manifest.name, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
});

// ---------- Agent skills (Q63): docs/07 PLUGIN-8..11 ----------

const SKILL_NAMES = ['cost-aware-research', 'mention-triage', 'search-operators', 'thread-writing'];
const SKILLS_ROOT = join(ROOT, DIR, lib.SKILLS_DIR);

const skills: Skill[] = readdirSync(SKILLS_ROOT)
  .sort()
  .map((name) => ({
    dir: name,
    text: readFileSync(join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8'),
    files: readdirSync(join(SKILLS_ROOT, name)),
  }));

const facts = lib.skillFacts({
  defs,
  costTable: budget.COST_TABLE,
  operationPrices: Object.entries(budget)
    .filter(([key, value]) => key.endsWith('_USD') && typeof value === 'number')
    .map(([, value]) => value as number),
  quoted: defs.flatMap((def) => [def.description, JSON.stringify(toolInputSchema(def))]),
});

const skillText = (name: string): string => {
  const text = skills.find((skill) => skill.dir === name)?.text;
  assert.ok(typeof text === 'string', `no skill ${name}`);
  return text;
};

/** The findings for one skill whose SKILL.md was changed by `edit`. */
const checkEdited = (name: string, edit: (text: string) => string, dir = name): string[] => {
  const text = edit(skillText(name));
  return lib.checkSkills({ skills: [{ dir, text, files: ['SKILL.md'] }], facts });
};

const replaceOnce = (text: string, from: string, to: string): string => {
  assert.ok(text.includes(from), `fixture text ${JSON.stringify(from)} is gone`);
  return text.replace(from, to);
};

test('PLUGIN-8: the committed skills pass the guard', () => {
  assert.deepEqual(
    skills.map((skill) => skill.dir),
    SKILL_NAMES,
  );
  assert.deepEqual(lib.checkSkills({ skills, facts }), []);
});

test('PLUGIN-8: the MCP skills extension loads the same folder without a warning', async () => {
  const warnings: unknown[] = [];
  const catalog = await loadSkills(SKILLS_ROOT, {
    strict: true,
    onWarning: (warning) => warnings.push(warning),
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    catalog.entries.map((entry) => [entry.uri, entry.frontmatter.name]),
    SKILL_NAMES.map((name) => [`skill://${name}/SKILL.md`, name]),
  );
});

test('PLUGIN-8: a skill folder without SKILL.md, or with other files, is a finding', () => {
  const findings = lib.checkSkills({
    skills: [
      { dir: 'empty', text: null, files: [] },
      { dir: 'mention-triage', text: skillText('mention-triage'), files: ['SKILL.md', 'run.sh'] },
    ],
    facts,
  });
  assert.match(findings.join('\n'), /skills\/empty has no SKILL\.md/);
  assert.match(findings.join('\n'), /other than SKILL\.md: run\.sh/);
  assert.match(lib.checkSkills({ skills: [], facts }).join('\n'), /holds no skill/);
});

test('PLUGIN-9: frontmatter is name and description, plain and within the limits', () => {
  const at = (edit: (text: string) => string, dir?: string): string =>
    checkEdited('mention-triage', edit, dir).join('\n');
  assert.match(
    at((t) => t, 'triage'),
    /name mention-triage is not the folder name/,
  );
  assert.match(
    at((t) => replaceOnce(t, 'name: mention-triage', 'name: Mention_Triage'), 'Mention_Triage'),
    /is not 1-64 lowercase letters/,
  );
  assert.match(
    at((t) =>
      replaceOnce(t, 'name: mention-triage\n', 'name: mention-triage\nallowed-tools: Bash\n'),
    ),
    /exactly name and description, found allowed-tools,description,name/,
  );
  assert.match(
    at((t) => replaceOnce(t, 'description: Triage', 'description: "Triage')),
    /must be a plain value/,
  );
  assert.match(
    at((t) => replaceOnce(t, 'description: Triage the', 'description: Note: triage the')),
    /must be a plain value/,
  );
  assert.match(
    at((t) => replaceOnce(t, 'description: Triage', `description: ${'a'.repeat(1025)} Triage`)),
    /description must be 1-1024 characters/,
  );
  assert.match(
    at((t) => t.replace(/^---\n[\s\S]*?\n---\n/, '')),
    /does not open with a --- frontmatter block/,
  );
  assert.match(
    at((t) => t + '\n'.repeat(lib.SKILL_MAX_LINES)),
    /SKILL\.md has \d+ lines, over 500/,
  );
});

test('PLUGIN-10: every named tool exists and has a price row of its cost class', () => {
  const rows = lib.priceRows(skillText('mention-triage'));
  assert.deepEqual(
    rows.map((row) => [row.tool, row.cls, row.amount]),
    [
      ['x_timeline_mentions', 'owned', 0.001],
      ['x_post_get', 'r:post', 0.005],
      ['x_user_get', 'r:user', 0.01],
      ['x_post_create', 'w:post', 0.015],
      ['x_post_hide_reply', 'w:action', 0.005],
    ],
  );
  for (const skill of skills) {
    for (const row of lib.priceRows(skill.text ?? '')) {
      assert.equal(row.cls, facts.tools.get(row.tool)?.costClass, `${skill.dir}: ${row.tool}`);
    }
  }

  const at = (edit: (text: string) => string): string =>
    checkEdited('mention-triage', edit).join('\n');
  assert.match(
    at((t) => t + '\nAlso call `x_post_renamed`.\n'),
    /names x_post_renamed, which is no tool of this server/,
  );
  assert.match(
    at((t) => t + '\nAlso call x_search_recent.\n'),
    /x_search_recent has no row in ## Prices/,
  );
  assert.match(
    at((t) => replaceOnce(t, '| `x_user_get` | `r:user` |', '| `x_user_get` | `r:post` |')),
    /x_user_get is priced as r:post, the server says r:user/,
  );
  assert.match(
    at((t) =>
      replaceOnce(t, '| `x_user_get` | `r:user` | $0.01', '| `x_user_get` | `r:user` | $0.005'),
    ),
    /x_user_get is listed at \$0\.005, not a price of r:user/,
  );
  assert.match(
    at((t) => replaceOnce(t, '| `x_user_get` | `r:user` |', '| `x_user_get` | `r:bogus` |')),
    /unknown cost class r:bogus/,
  );
  assert.match(
    at((t) =>
      replaceOnce(
        t,
        '| `x_user_get` | `r:user` | $0.01 per user returned',
        '| `x_user_get` | `r:user` | per user',
      ),
    ),
    /the x_user_get row states no price/,
  );
});

test('PLUGIN-10: every dollar amount is a price the server states', () => {
  assert.match(
    checkEdited('cost-aware-research', (t) => t + '\nA page of 100 costs $0.50.\n').join('\n'),
    /quotes \$0\.5, which is no price the server states/,
  );
  // The URL price is quoted by x_post_create's own schema, so a skill may repeat it.
  assert.ok(skillText('thread-writing').includes('$0.20'));
});

test('PLUGIN-11: the untrusted-content rule everywhere, the approval rule beside writes', () => {
  for (const skill of skills) {
    const text = (skill.text ?? '').replace(/\s+/g, ' ');
    assert.ok(text.includes(lib.UNTRUSTED_RULE), `${skill.dir} carries the untrusted rule`);
  }
  // The rules may wrap anywhere: match them across line breaks, remove them, keep the rest.
  const ruleAt = (rule: string): RegExp =>
    new RegExp(
      rule
        .split(' ')
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('\\s+'),
    );
  const without =
    (rule: string) =>
    (t: string): string => {
      assert.match(t, ruleAt(rule));
      return t.replace(ruleAt(rule), '');
    };
  assert.match(
    checkEdited('search-operators', without(lib.UNTRUSTED_RULE)).join('\n'),
    /search-operators lacks the untrusted-content rule/,
  );

  assert.match(
    checkEdited('thread-writing', without(lib.APPROVAL_RULE)).join('\n'),
    /names a write tool but lacks the approval rule/,
  );
  // A skill that only reads needs no approval rule.
  assert.ok(!skillText('cost-aware-research').replace(/\s+/g, ' ').includes(lib.APPROVAL_RULE));
  assert.ok(facts.tools.get('x_post_create')?.write === true);
  assert.ok(facts.tools.get('x_search_recent')?.write === false);
});
