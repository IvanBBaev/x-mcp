// Claude Code plugin guard (Q55). Companion to scripts/mcpb-guard.mjs and
// scripts/server-json-guard.mjs — same house style: `process.stdout.write` for output, a
// non-zero exit on a real finding. It runs in `npm run gates`, after the build.
//
//   node scripts/plugin-guard.mjs           # verify: exit 1 on drift
//   node scripts/plugin-guard.mjs --write   # regenerate plugin.json and hooks.json
//
// WHY. `plugin/.claude-plugin/plugin.json` is a fourth copy of the version, the identity and the
// settings surface, and `plugin/hooks/hooks.json` names every write tool by hand-unreadable
// callable name. Both are data nothing imports, so a release bump or a new write tool would
// leave the plugin pinned to an old version or asking about too few tools, silently. Here both
// files are derived (scripts/lib/plugin-surface.mjs says from what) and the committed copies
// must equal the derivation.
//
// The skills in `plugin/skills/` (Q63) are written by hand, not derived: here they are checked
// against the registry and the price table of the build, so a renamed tool or a changed price
// fails the gate (the rules are `checkSkills` in the same library). `--write` leaves them alone.
//
// The write tools are read out of the live registry the way scripts/docs-gen.mjs does it: the
// server is composed with an app-only credential, the `full` preset, every availability class,
// the DM cells and every opt-in package (`X_MCP_PACKAGES=all`, Q89: an opt-in package can carry
// write tools), so every tool that can be registered is present.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

import { isCredentialName } from './lib/env-surface.mjs';
import {
  PLUGIN_DIR,
  SKILLS_DIR,
  buildHooks,
  buildPluginManifest,
  checkPlugin,
  checkSkills,
  skillFacts,
  writeToolNames,
} from './lib/plugin-surface.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BUILD = new URL('../build/src/', import.meta.url);
const MANIFEST_FILE = path.join(ROOT, PLUGIN_DIR, '.claude-plugin', 'plugin.json');
const HOOKS_FILE = path.join(ROOT, PLUGIN_DIR, 'hooks', 'hooks.json');
const README_FILE = path.join(ROOT, PLUGIN_DIR, 'README.md');
const SKILLS_ROOT = path.join(ROOT, PLUGIN_DIR, SKILLS_DIR);

const BASE_ENV = {
  X_MCP_AUTH_MODE: 'app-only',
  X_MCP_BEARER_TOKEN: 'plugin-guard-not-a-real-credential',
  X_MCP_AVAILABILITY: 'pilot,premium-user,enterprise',
  X_MCP_POLICY: 'full',
  X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
  X_MCP_PACKAGES: 'all',
};

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** The registered tools, and what the skill rules compare against (prices, quoted text). */
async function loadBuild() {
  try {
    const config = await import(new URL('core/config.js', BUILD).href);
    const compose = await import(new URL('mcp/compose.js', BUILD).href);
    const budget = await import(new URL('core/budget.js', BUILD).href);
    const schema = await import(new URL('mcp/schema.js', BUILD).href);
    const defs = compose.composeServer(config.parseConfig(BASE_ENV)).registry.all();
    const operationPrices = Object.entries(budget)
      .filter(([key, value]) => key.endsWith('_USD') && typeof value === 'number')
      .map(([, value]) => value);
    const quoted = defs.flatMap((def) => [
      def.description,
      JSON.stringify(schema.toolInputSchema(def)),
    ]);
    const facts = skillFacts({ defs, costTable: budget.COST_TABLE, operationPrices, quoted });
    return { defs, facts };
  } catch (error) {
    process.stderr.write(
      `plugin-guard: cannot load the compiled build from ${BUILD.href}; run \`npm run build\` ` +
        `first (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.exit(2);
  }
}

/** Every skill folder: its name, its SKILL.md (null when missing) and its file names. */
function readSkills() {
  if (!fs.existsSync(SKILLS_ROOT)) return [];
  return fs
    .readdirSync(SKILLS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(SKILLS_ROOT, entry.name);
      const file = path.join(dir, 'SKILL.md');
      return {
        dir: entry.name,
        text: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null,
        files: fs.readdirSync(dir),
      };
    });
}

/** Write a JSON file the way Prettier formats it, so `format:check` stays green. */
async function writeFormatted(file, value) {
  const prettier = await import('prettier');
  const options = (await prettier.resolveConfig(file)) ?? {};
  const text = await prettier.format(JSON.stringify(value), { ...options, filepath: file });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function main() {
  const pkg = readJson(path.join(ROOT, 'package.json'));
  const mcpb = readJson(path.join(ROOT, 'manifest.json'));
  const { defs, facts } = await loadBuild();
  const skills = readSkills();
  const expectedManifest = buildPluginManifest({ pkg, mcpb });
  const expectedHooks = buildHooks({ pluginName: pkg.name, writeTools: writeToolNames(defs) });

  if (process.argv.includes('--write')) {
    await writeFormatted(MANIFEST_FILE, expectedManifest);
    await writeFormatted(HOOKS_FILE, expectedHooks);
    process.stdout.write(
      `plugin-guard: wrote ${path.relative(ROOT, MANIFEST_FILE)} and ${path.relative(ROOT, HOOKS_FILE)}\n`,
    );
  }

  const findings = checkPlugin({
    actualManifest: readJson(MANIFEST_FILE),
    actualHooks: readJson(HOOKS_FILE),
    expectedManifest,
    expectedHooks,
    isCredentialName,
    registered: defs.map((def) => def.name),
    readme: fs.readFileSync(README_FILE, 'utf8'),
  }).concat(checkSkills({ skills, facts }));
  if (findings.length > 0) {
    for (const finding of findings) process.stdout.write(`FAIL ${finding}\n`);
    process.stdout.write(
      'plugin-guard: run `npm run build && node scripts/plugin-guard.mjs --write` to regenerate\n',
    );
    process.exit(1);
  }
  const writes = expectedHooks.hooks.PreToolUse[0].matcher.split('|').length;
  process.stdout.write(
    `plugin-guard: OK (${pkg.name}@${pkg.version}, ${Object.keys(expectedManifest.userConfig).length} ` +
      `options, hook asks before ${writes} write tools, ${skills.length} skills)\n`,
  );
}

await main();
