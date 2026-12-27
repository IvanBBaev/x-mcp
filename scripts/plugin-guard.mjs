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
// The write tools are read out of the live registry the way scripts/docs-gen.mjs does it: the
// server is composed with an app-only credential, the `full` preset, every availability class
// and the DM cells, so every registered tool is present.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

import { isCredentialName } from './lib/env-surface.mjs';
import {
  PLUGIN_DIR,
  buildHooks,
  buildPluginManifest,
  checkPlugin,
  writeToolNames,
} from './lib/plugin-surface.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const BUILD = new URL('../build/src/', import.meta.url);
const MANIFEST_FILE = path.join(ROOT, PLUGIN_DIR, '.claude-plugin', 'plugin.json');
const HOOKS_FILE = path.join(ROOT, PLUGIN_DIR, 'hooks', 'hooks.json');
const README_FILE = path.join(ROOT, PLUGIN_DIR, 'README.md');

const BASE_ENV = {
  X_MCP_AUTH_MODE: 'app-only',
  X_MCP_BEARER_TOKEN: 'plugin-guard-not-a-real-credential',
  X_MCP_AVAILABILITY: 'pilot,premium-user,enterprise',
  X_MCP_POLICY: 'full',
  X_MCP_POLICY_ALLOW: 'read:dm,write:dm',
};

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function registryDefs() {
  try {
    const config = await import(new URL('core/config.js', BUILD).href);
    const compose = await import(new URL('mcp/compose.js', BUILD).href);
    return compose.composeServer(config.parseConfig(BASE_ENV)).registry.all();
  } catch (error) {
    process.stderr.write(
      `plugin-guard: cannot load the compiled build from ${BUILD.href}; run \`npm run build\` ` +
        `first (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.exit(2);
  }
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
  const defs = await registryDefs();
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
  });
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
      `options, hook asks before ${writes} write tools)\n`,
  );
}

await main();
