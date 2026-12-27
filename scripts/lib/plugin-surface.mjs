// The Claude Code plugin in `plugin/` (Q55): what its two JSON files must contain, derived from
// facts the repo already states, and the rules that judge them. Shared by
// scripts/plugin-guard.mjs (the gate, and `--write` to regenerate) and
// test/plugin-surface.test.ts. Node stdlib only.
//
// SOURCES OF TRUTH. Nothing in `plugin/.claude-plugin/plugin.json` or `plugin/hooks/hooks.json`
// is decided there:
//
//   * identity, version and licence come from package.json, so the `npx` pin is always the
//     version this commit would publish;
//   * the display name, description, author, keywords and the whole settings surface (env map
//     and the options that feed it) come from the Claude Desktop bundle manifest
//     (`manifest.json`), which scripts/mcpb-guard.mjs already keeps in lockstep with server.json
//     and src/core/config.ts — so the plugin asks for exactly what the bundle asks for;
//   * the tools the hook asks about are the registry's tools whose policy cell is not `read:*`
//     (the same rule as the write audit, the write-rate guard and `X_MCP_CONFIRM_WRITES all`).
//
// THE HOOK. One `PreToolUse` entry whose matcher is the exact list of write-tool names as
// Claude Code calls them (`mcp__plugin_<plugin>_<server>__<tool>`): letters, digits, `_`, `-`
// and `|` only, so Claude Code reads it as a list of exact names, never as a regular
// expression. The command prints one fixed decision, `ask`, and reads nothing, so it needs no
// script file, no interpreter and no exec bit: `echo '<json>'` means the same in the POSIX
// shell (macOS, Linux, Git Bash on Windows) and in PowerShell (Windows without Git Bash).
// `onFailure: "block"` makes a hook that cannot start refuse the call instead of letting it
// through. The decision text therefore keeps to a character set that neither shell rewrites.

/** The plugin's directory in the repo. The plugin's name is the npm package name. */
export const PLUGIN_DIR = 'plugin';

/** The key of the one MCP server, as in the README's client snippets and install links. */
export const SERVER_KEY = 'x';

/** The only host the server sends requests to (src/api/http.ts, src/api/oauth2/signin.ts). */
export const NETWORK_HOSTS = ['api.x.com'];

/** What the permission prompt shows beside `[plugin:x-mcp-ai]`. */
export const CONFIRM_REASON =
  'x-mcp-ai: this tool changes your X account (it posts, sends, follows, bookmarks, edits a list, ' +
  'uploads or deletes) and may cost credits. Allow it only if the input is what you want sent.';

/** Characters the decision text may use: nothing either shell would expand or end a quote on. */
const SAFE_TEXT = /^[A-Za-z0-9 .,:()-]+$/;

/** Fields a `userConfig` option may carry (the plugin reference: a strict object). */
const OPTION_FIELDS = [
  'type',
  'title',
  'description',
  'required',
  'default',
  'multiple',
  'sensitive',
  'min',
  'max',
];

const REF = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/;
const EXACT_PIN = /^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** `git+https://host/owner/repo.git` → `https://host/owner/repo`. */
function normalizeRepoUrl(url) {
  return String(url)
    .replace(/^git\+/, '')
    .replace(/\.git$/, '');
}

/** The name Claude Code gives a tool of a plugin's MCP server (code.claude.com/docs/en/mcp). */
export function callableName(pluginName, serverKey, tool) {
  const segment = `plugin_${pluginName}_${serverKey}`.replace(/[^A-Za-z0-9_-]/g, '_');
  return `mcp__${segment}__${tool}`;
}

/** Tool names whose policy cell is a write (anything but `read:*`), in registry order. */
export function writeToolNames(defs) {
  return defs.filter((def) => !String(def.policy).startsWith('read:')).map((def) => def.name);
}

/** The shell command of the hook: print the `ask` decision. */
export function hookCommand(reason = CONFIRM_REASON) {
  const decision = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason,
    },
  };
  return `echo '${JSON.stringify(decision)}'`;
}

/** `plugin/.claude-plugin/plugin.json`, from package.json and manifest.json. */
export function buildPluginManifest({ pkg, mcpb }) {
  const env = mcpb.server?.mcp_config?.env ?? {};
  const userConfig = {};
  for (const [key, option] of Object.entries(mcpb.user_config ?? {})) {
    const copy = {};
    for (const field of OPTION_FIELDS) if (field in option) copy[field] = option[field];
    userConfig[key] = copy;
  }
  return {
    name: pkg.name,
    displayName: mcpb.display_name,
    version: pkg.version,
    description: mcpb.description,
    author: { ...mcpb.author },
    homepage: pkg.homepage,
    repository: normalizeRepoUrl(pkg.repository?.url),
    license: pkg.license,
    keywords: [...(mcpb.keywords ?? [])],
    network: { hosts: [...NETWORK_HOSTS] },
    mcpServers: {
      [SERVER_KEY]: {
        command: 'npx',
        args: ['-y', `${pkg.name}@${pkg.version}`],
        env: { ...env },
      },
    },
    userConfig,
  };
}

/** `plugin/hooks/hooks.json`, from the plugin name and the write tools. */
export function buildHooks({ pluginName, writeTools }) {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: writeTools.map((tool) => callableName(pluginName, SERVER_KEY, tool)).join('|'),
          hooks: [{ type: 'command', command: hookCommand(), onFailure: 'block' }],
        },
      ],
    },
  };
}

/** Words of a README outside fenced code blocks (the directory counts only those). */
export function readmeWords(markdown) {
  const prose = String(markdown).replace(/```[\s\S]*?```/g, ' ');
  return prose.split(/\s+/).filter((word) => /[A-Za-z0-9]/.test(word)).length;
}

/** Stable JSON for a structural comparison (key order ignored). */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

/** First path where two JSON values differ, or null. */
export function firstDifference(actual, expected, path = '') {
  if (JSON.stringify(canonical(actual)) === JSON.stringify(canonical(expected))) return null;
  const bothObjects =
    actual !== null &&
    expected !== null &&
    typeof actual === 'object' &&
    typeof expected === 'object' &&
    Array.isArray(actual) === Array.isArray(expected);
  if (!bothObjects) return path || '(root)';
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of keys) {
    const found = firstDifference(actual[key], expected[key], `${path}${path ? '.' : ''}${key}`);
    if (found !== null) return found;
  }
  return path || '(root)';
}

/**
 * Judge the plugin. `actual*` are the committed files, parsed; `expected*` what the build
 * functions produce; `isCredentialName` the head-noun rule of scripts/lib/env-surface.mjs;
 * `registered` every tool name the registry knows. Returns one message per finding.
 */
export function checkPlugin({
  actualManifest,
  actualHooks,
  expectedManifest,
  expectedHooks,
  isCredentialName,
  registered,
  readme,
}) {
  const findings = [];
  const manifestDiff = firstDifference(actualManifest, expectedManifest);
  if (manifestDiff !== null) {
    findings.push(
      `plugin.json differs from what package.json and manifest.json give, first at ${manifestDiff}`,
    );
  }
  const hooksDiff = firstDifference(actualHooks, expectedHooks);
  if (hooksDiff !== null) {
    findings.push(`hooks.json differs from the registry's write tools, first at ${hooksDiff}`);
  }

  // Rules that hold whatever the sources say, so a wrong source cannot slip through either.
  const name = String(actualManifest?.name ?? '');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)) {
    findings.push(`plugin name ${JSON.stringify(name)} is not lowercase kebab-case of 1-64`);
  }
  const server = actualManifest?.mcpServers?.[SERVER_KEY];
  if (server === undefined) {
    findings.push(`plugin.json declares no MCP server "${SERVER_KEY}"`);
  } else {
    const args = Array.isArray(server.args) ? server.args : [];
    if (server.command !== 'npx' || args.length !== 2 || args[0] !== '-y') {
      findings.push('the MCP server must start as `npx -y <package>@<version>` and nothing else');
    } else if (!EXACT_PIN.test(String(args[1]))) {
      findings.push(`the npx package ${JSON.stringify(args[1])} is not pinned to an exact version`);
    } else if (args[1] !== `${name}@${actualManifest.version}`) {
      findings.push(`the npx pin ${args[1]} is not ${name}@${actualManifest.version}`);
    }
    const options = actualManifest.userConfig ?? {};
    const used = new Set();
    for (const [variable, value] of Object.entries(server.env ?? {})) {
      const ref = REF.exec(String(value));
      if (ref === null) {
        findings.push(`${variable} must be one \${user_config.<key>} reference, not a value`);
        continue;
      }
      const option = options[ref[1]];
      used.add(ref[1]);
      if (option === undefined) {
        findings.push(`${variable} references undeclared userConfig.${ref[1]}`);
      } else if (isCredentialName(variable) && option.sensitive !== true) {
        findings.push(`userConfig.${ref[1]} feeds the credential ${variable} but is not sensitive`);
      }
    }
    for (const key of Object.keys(options)) {
      if (!used.has(key)) findings.push(`userConfig.${key} is declared but no variable uses it`);
    }
  }

  const entries = actualHooks?.hooks?.PreToolUse ?? [];
  if (entries.length !== 1) {
    findings.push(`hooks.json must hold exactly one PreToolUse entry, found ${entries.length}`);
  } else {
    const matcher = String(entries[0].matcher ?? '');
    if (!/^[A-Za-z0-9_|-]+$/.test(matcher)) {
      findings.push('the hook matcher must be a list of exact names (letters, digits, _ - |)');
    }
    const prefix = callableName(name, SERVER_KEY, '');
    for (const callable of matcher.split('|')) {
      const tool = callable.startsWith(prefix) ? callable.slice(prefix.length) : null;
      if (tool === null || !registered.includes(tool)) {
        findings.push(`the hook matcher names ${callable}, which is no tool of this server`);
      }
    }
    for (const hook of entries[0].hooks ?? []) {
      if (hook.onFailure !== 'block') findings.push('the hook must set onFailure: "block"');
      if (hook.command !== hookCommand(CONFIRM_REASON)) {
        findings.push('the hook command is not the fixed `ask` decision');
      }
    }
  }
  if (!SAFE_TEXT.test(CONFIRM_REASON)) {
    findings.push('the decision text uses a character a shell could rewrite');
  }

  if (readmeWords(readme) < 40) {
    findings.push('plugin/README.md needs at least 40 words outside code blocks');
  }
  return findings;
}
