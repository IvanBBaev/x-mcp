// MCP-registry manifest guard (WP-0.8, the 1.0 acceptance checklist in docs/08 §9).
// Companion to scripts/docs-gen.mjs, scripts/context-gate.mjs and scripts/coverage-guard.mjs
// — Node stdlib for the checkout check, `process.stdout.write` for output, a non-zero exit
// on a real finding. Only --installed needs the checkout's TypeScript parser.
//
//   node scripts/server-json-guard.mjs
//   node scripts/server-json-guard.mjs --installed /path/to/node_modules/x-mcp-ai
//
// WHY. `server.json` is the manifest the MCP registry publishes from, and it duplicates facts
// that live elsewhere in the repo: the package version, the npm package name, and the set of
// environment variables an operator is told to set. Duplicated facts drift. A stale version
// makes `mcp-publish` reject the release (or, worse, publishes a manifest pointing at a
// version that was never cut); a typo'd env var sends operators to a name the server does not
// read, and the CFG-8 unknown-variable warning is the only symptom. None of that is covered by
// the type checker or the test suite, because `server.json` is data no TypeScript file imports.
//
// WHAT IS CHECKED
//
//   1. Version lockstep — `server.json` `version`, `packages[*].version`, `package.json`
//      `version` and `SERVER_VERSION` in `src/mcp/server.ts` (what the server reports in the
//      MCP handshake) are one number written four times.
//   2. Identity lockstep — `packages[*].identifier` is the npm package name, and the manifest
//      `name` matches `package.json` `mcpName` (npm's own registry validation compares those
//      two; a mismatch fails at publish time, which is the worst moment to find out).
//   3. Transport shape — `stdio` with the `npx` runtime hint, from an `npm` registry package.
//      This server has no HTTP transport (MCP-2); a manifest promising one would be a lie.
//   4. Secret marking — every credential-bearing variable carries `"isSecret": true`, so hosts
//      mask it instead of echoing it into a log or a shared config UI. See below.
//   5. Reachability — every variable the manifest advertises is one `src/core/config.ts`
//      actually recognizes. The converse is deliberately NOT asserted: the manifest is a
//      curated discovery aid for operators, not an exhaustive table of every knob (the full
//      table is docs/02 §4), so vars like `X_MCP_LOG_LEVEL` may legitimately be omitted.
//   6. Description length — the registry caps `description` at 100 and rejects the publish
//      with HTTP 422 `expected length <= 100` past that. The v0.8.0 backfill found out in
//      the pipeline; this guard fails before the pipeline can.
//
// THE SECRET RULE, AND WHY IT IS NOT A SUBSTRING MATCH. The obvious rule — "the name contains
// TOKEN, KEY or SECRET" — is wrong here, and wrong in a way that would have to be silenced
// with exceptions the moment it is written: `X_MCP_TOKEN_FILE` is a path and
// `X_MCP_TOKEN_KEYCHAIN` is a backend selector flag, and marking either one secret would hide
// from the operator the very value they need to see to diagnose a token-store problem.
//
// The rule used instead is grammatical rather than a name list. In an English compound noun
// the LAST word is the head — the thing itself — and everything before it is a qualifier. So a
// variable holds a credential exactly when the head of its name IS a credential noun:
//
//     X_MCP_CLIENT_SECRET   head SECRET     -> a secret            -> must be marked
//     X_MCP_BEARER_TOKEN    head TOKEN      -> a token             -> must be marked
//     X_MCP_TOKEN_FILE      head FILE       -> a file (of tokens)  -> must NOT be marked
//     X_MCP_TOKEN_KEYCHAIN  head KEYCHAIN   -> a keychain          -> must NOT be marked
//     X_MCP_CLIENT_ID       head ID         -> an identifier       -> must NOT be marked
//
// Nothing is allowlisted: the two exclusions above fall out of the grammar, and so does any
// future `*_PATH`, `*_DIR` or `*_MODE`. Conversely a future `X_MCP_API_KEY`, `X_MCP_APP_SECRET`
// or `X_MCP_WEBHOOK_TOKEN` fails this guard on the day it is added unless the flag is set.
// Segments are compared for EQUALITY, never containment, which is what keeps KEYCHAIN from
// being read as KEY. The head-noun set (`CREDENTIAL_HEADS` in scripts/lib/env-surface.mjs, shared
// with scripts/mcpb-guard.mjs) is the only thing to extend if a new credential shape appears.
//
// Over-marking (a non-credential variable flagged secret) is reported as a warning rather than
// a failure: hiding a value the operator could have seen is a usability cost, not a leak, and
// the deliberate case — a name whose head noun this list has not learned yet — should not
// break the build. Under-marking is the security bug, and that fails.

import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';

import { isCredentialName, knownVars } from './lib/env-surface.mjs';

const REPO = new URL('../', import.meta.url);

const MANIFEST = 'server.json';
const MANIFEST_PACKAGE = 'package.json';
const CONFIG = 'src/core/config.ts';
const SERVER = 'src/mcp/server.ts';

/**
 * The registry's hard cap on the manifest description, learned the honest way: the v0.8.0
 * backfill publish came back HTTP 422 `expected length <= 100` for a 155-character
 * description. Measured here in UTF-8 bytes — the strictest reading of "length" — so a
 * multi-byte character cannot pass a code-point count locally and still trip the registry.
 */
const MAX_DESCRIPTION_BYTES = 100;

/** The transport shape this server actually implements (MCP-2). */
const EXPECTED_TRANSPORT = 'stdio';
const EXPECTED_RUNTIME_HINT = 'npx';
const EXPECTED_REGISTRY_TYPE = 'npm';

// --- Repo access --------------------------------------------------------------------------

function readRepoFile(relative) {
  return fs.readFileSync(new URL(relative, REPO), 'utf8');
}

function readJson(relative) {
  try {
    return JSON.parse(readRepoFile(relative));
  } catch (error) {
    process.stderr.write(
      `server-json-guard: cannot read ${relative}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }
}

/** The version the running server reports, or `undefined` when the declaration moved. */
function serverVersion() {
  return /^export const SERVER_VERSION = '([^']+)';$/m.exec(readRepoFile(SERVER))?.[1];
}

// Use fixed package-relative paths. Never load the installed code or follow
// an entry-point path supplied by installed metadata.
const LAUNCHER = 'bin/x-mcp-ai.cjs';
const ENTRY_POINT = 'build/src/index.js';

// The package itself can be linked by a workspace. Reject links within it so an
// unrelated file cannot stand in for a missing piece of the installed package.
function installedFile(directory, relative) {
  let file = directory;
  let stat;
  for (const part of relative.split('/')) {
    file = join(file, part);
    stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return undefined;
  }
  return stat.isFile() ? { file, size: stat.size } : undefined;
}

function readInstalled(directory, relative) {
  const source = installedFile(directory, relative);
  if (!source) throw new Error('Expected a regular file');
  return fs.readFileSync(source.file, 'utf8');
}

// Inspect the exported constant without evaluating any installed code. A line
// in a comment or a template literal is not a version declaration.
function installedVersion(compiled, ts) {
  const file = ts.createSourceFile(
    'server.js',
    compiled,
    ts.ScriptTarget.ESNext,
    false,
    ts.ScriptKind.JS,
  );
  if (file.parseDiagnostics.length) return undefined;
  let version;
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const list = statement.declarationList;
    for (const { name, initializer } of list.declarations) {
      if (!ts.isIdentifier(name) || name.text !== 'SERVER_VERSION') continue;
      if (
        version !== undefined ||
        !(list.flags & ts.NodeFlags.Const) ||
        !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
        !initializer ||
        !ts.isStringLiteral(initializer)
      ) {
        return undefined;
      }
      version = initializer.text;
    }
  }
  return version;
}

function checkInstalled(findings, requested, manifest, entry, ts) {
  // Resolve the original path before join() can collapse a missing or linked
  // component followed by ".." and inspect a different installation.
  const directory = fs.realpathSync.native(requested);
  const pkg = JSON.parse(readInstalled(directory, MANIFEST_PACKAGE));
  const compiled = readInstalled(directory, 'build/src/mcp/server.js');
  const runtime = installedVersion(compiled, ts);
  const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.[entry?.identifier];
  if (typeof bin !== 'string' || bin.replace(/^\.\//, '') !== LAUNCHER) {
    findings.push('installed package bin does not name the expected npx launcher');
  }
  if (pkg?.type !== 'module') findings.push('installed package type must be module');
  for (const relative of [LAUNCHER, ENTRY_POINT]) {
    if (!installedFile(directory, relative)?.size) {
      findings.push(`installed package is missing a non-empty ${relative}`);
    }
  }
  // An installed manifest need not be trusted. Report field names without
  // echoing values, local paths, parser diagnostics or any file contents.
  for (const [field, value, expected] of [
    ['name', pkg?.name, entry?.identifier],
    ['mcpName', pkg?.mcpName, manifest.name],
    ['version', pkg?.version, entry?.version],
    ['SERVER_VERSION', runtime, manifest.version],
  ]) {
    if (typeof value !== 'string' || value.length === 0 || value !== expected) {
      findings.push(`installed package ${field} is missing or differs from ${MANIFEST}`);
    }
  }
}

// --- Checks -------------------------------------------------------------------------------

function checkLockstep(findings, manifest, pkg, entry, index, runtime) {
  const versions = [
    [`${MANIFEST} version`, manifest.version],
    [`${MANIFEST} packages[${index}].version`, entry?.version],
    [`${MANIFEST_PACKAGE} version`, pkg.version],
    [`${SERVER} SERVER_VERSION`, runtime],
  ];
  const distinct = new Set(versions.map(([, value]) => value));
  if (distinct.size !== 1 || typeof runtime !== 'string' || !runtime) {
    findings.push(
      `version is not in lockstep: ${versions.map(([label, value]) => `${label}=${value ?? '(missing)'}`).join(', ')}`,
    );
  }

  if (typeof pkg.name !== 'string' || !pkg.name || entry?.identifier !== pkg.name) {
    findings.push(
      `${MANIFEST} packages[${index}].identifier is "${entry?.identifier ?? '(missing)'}", ` +
        `the npm package is "${pkg.name}"`,
    );
  }
}

function checkRegistryName(findings, manifest, pkg) {
  if (typeof pkg.mcpName !== 'string' || !pkg.mcpName || manifest.name !== pkg.mcpName) {
    findings.push(
      `${MANIFEST} name is "${manifest.name ?? '(missing)'}", ` +
        `${MANIFEST_PACKAGE} mcpName is "${pkg.mcpName ?? '(missing)'}" — npm rejects the ` +
        `publish when those disagree`,
    );
  }
}

function checkDescription(findings, manifest) {
  const description = manifest.description;
  if (typeof description !== 'string' || description.trim().length === 0) {
    findings.push(`${MANIFEST} has no description — the registry listing would say nothing`);
    return;
  }
  const bytes = Buffer.byteLength(description, 'utf8');
  if (bytes > MAX_DESCRIPTION_BYTES) {
    findings.push(
      `${MANIFEST} description is ${bytes} bytes, the MCP Registry rejects anything over ` +
        `${MAX_DESCRIPTION_BYTES} (HTTP 422 "expected length <= 100")`,
    );
  }
}

function checkTransport(findings, entry, index) {
  const label = `${MANIFEST} packages[${index}]`;
  if (entry.transport?.type !== EXPECTED_TRANSPORT) {
    findings.push(
      `${label}.transport.type is "${entry.transport?.type ?? '(missing)'}", ` +
        `this server only speaks "${EXPECTED_TRANSPORT}"`,
    );
  }
  if (entry.runtimeHint !== EXPECTED_RUNTIME_HINT) {
    findings.push(
      `${label}.runtimeHint is "${entry.runtimeHint ?? '(missing)'}", ` +
        `expected "${EXPECTED_RUNTIME_HINT}"`,
    );
  }
  if (entry.registryType !== EXPECTED_REGISTRY_TYPE) {
    findings.push(
      `${label}.registryType is "${entry.registryType ?? '(missing)'}", ` +
        `expected "${EXPECTED_REGISTRY_TYPE}"`,
    );
  }
}

function checkEnvironment(findings, warnings, entry, recognized) {
  const vars = entry?.environmentVariables;
  if (!Array.isArray(vars)) {
    findings.push(`${MANIFEST} environmentVariables must be an array`);
    return [];
  }
  if (vars.length === 0) {
    findings.push(`${MANIFEST} lists no environment variables — the operator has nothing to set`);
    return vars;
  }

  const seen = new Set();
  for (const variable of vars) {
    const name = variable?.name;
    if (typeof name !== 'string' || name.length === 0) {
      findings.push(`${MANIFEST} has an environment variable with no name`);
      continue;
    }
    if (seen.has(name)) findings.push(`${MANIFEST} lists ${name} twice`);
    seen.add(name);

    if (typeof variable.description !== 'string' || variable.description.trim().length === 0) {
      findings.push(`${MANIFEST}: ${name} has no description`);
    }

    const credential = isCredentialName(name);
    if (credential && variable.isSecret !== true) {
      findings.push(
        `${MANIFEST}: ${name} names a credential (head noun ` +
          `"${name.split('_').pop()}") but is not marked "isSecret": true — hosts will echo it`,
      );
    }
    if (!credential && variable.isSecret === true) {
      warnings.push(
        `${MANIFEST}: ${name} is marked secret but its head noun ` +
          `"${name.split('_').pop()}" is not a credential noun — either the marking is ` +
          `over-cautious or CREDENTIAL_HEADS in scripts/lib/env-surface.mjs needs the noun added`,
      );
    }

    if (recognized === null) continue;
    if (!recognized.has(name)) {
      findings.push(
        `${MANIFEST}: ${name} is not recognized by ${CONFIG} — an operator who sets it gets ` +
          `the CFG-8 "unknown variable" warning and no effect`,
      );
    }
  }
  return vars;
}

// --- Main -----------------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (
    args.length > 0 &&
    (args.length !== 2 || args[0] !== '--installed' || !args[1].trim() || args[1].startsWith('-'))
  ) {
    process.stderr.write('Usage: node scripts/server-json-guard.mjs [--installed DIRECTORY]\n');
    return 2;
  }
  const installed = args[1];
  const manifest = readJson(MANIFEST);
  const pkg = readJson(MANIFEST_PACKAGE);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    process.stderr.write('server-json-guard: FAIL — expected a server.json object\n');
    return 1;
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    process.stderr.write('server-json-guard: FAIL — expected a package.json object\n');
    return 1;
  }
  const packages = Array.isArray(manifest.packages) ? manifest.packages : [];

  const findings = [];
  const warnings = [];

  if (packages.length === 0) {
    findings.push(`${MANIFEST} has no packages[0] entry — nothing to publish`);
  }
  if (
    manifest.remotes !== undefined &&
    (!Array.isArray(manifest.remotes) || manifest.remotes.length > 0)
  ) {
    findings.push(`${MANIFEST} advertises remotes but this server only speaks stdio`);
  }

  const recognized = knownVars(readRepoFile(CONFIG));
  if (recognized === null) {
    // Same stance as the docs gate: a check that quietly stops checking is worse than none.
    findings.push(
      `cannot find the KNOWN_VARS set in ${CONFIG} — this guard can no longer verify that the ` +
        `advertised variables are read; fix the anchor or this check`,
    );
  }

  checkRegistryName(findings, manifest, pkg);
  checkDescription(findings, manifest);

  // A second advertised launch option must satisfy the same checks as the first.
  const runtime = serverVersion();
  const vars = [];
  for (const [index, entry] of packages.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      findings.push(`${MANIFEST} packages[${index}] must be an object`);
      continue;
    }
    checkLockstep(findings, manifest, pkg, entry, index, runtime);
    checkTransport(findings, entry, index);
    const errors = [];
    const notes = [];
    const declared = checkEnvironment(errors, notes, entry, recognized);
    for (const variable of declared) vars.push(variable);
    for (const error of errors) findings.push(`packages[${index}]: ${error}`);
    for (const note of notes) warnings.push(`packages[${index}]: ${note}`);
  }
  if (installed && packages.length) {
    let ts;
    try {
      ts = createRequire(import.meta.url)('typescript');
    } catch {
      process.stderr.write('server-json-guard: --installed needs TypeScript in the checkout\n');
      return 2;
    }
    try {
      checkInstalled(findings, installed, manifest, packages[0], ts);
    } catch {
      process.stderr.write(
        'server-json-guard: cannot read installed package.json or build/src/mcp/server.js\n',
      );
      return 2;
    }
  }
  for (const warning of warnings) process.stdout.write(`server-json-guard: warning: ${warning}\n`);

  if (findings.length > 0) {
    process.stderr.write(`server-json-guard: FAIL — ${findings.length} finding(s)\n\n`);
    for (const finding of findings) process.stderr.write(`  ${finding}\n`);
    process.stderr.write('\n');
    return 1;
  }

  const secrets = vars.filter((variable) => variable.isSecret === true).length;
  process.stdout.write(
    `server-json-guard: PASS — v${manifest.version} in lockstep, ` +
      (installed ? 'installed package and compiled server checked, ' : '') +
      `${EXPECTED_TRANSPORT}/${EXPECTED_RUNTIME_HINT} transport, ` +
      `${vars.length} env var(s) all read by ${CONFIG} (${secrets} marked secret)\n`,
  );
  return 0;
}

process.exitCode = main();
