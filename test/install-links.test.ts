// INSTALL guard (docs/07-corner-cases.md INSTALL-1..3): the one-click install links in README.md
// and docs/10-operator-guide.md hold an encoded copy of the client config, so a stale version pin
// or a pasted credential inside one is invisible in review. Every link is decoded here and
// compared with server.json.
//
// After a version bump INSTALL-1 fails and prints the links to paste into both files.

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

interface Manifest {
  packages: {
    identifier: string;
    version: string;
    environmentVariables: { name: string; isSecret?: boolean }[];
  }[];
}

interface Install {
  name: string | null;
  command: unknown;
  args: unknown;
  env: Record<string, unknown>;
}

const FILES = ['README.md', 'docs/10-operator-guide.md'];

const read = (file: string): string => readFileSync(join(process.cwd(), file), 'utf8');

const manifest = JSON.parse(read('server.json')) as Manifest;
const entry = manifest.packages[0];
assert.ok(entry, 'server.json has no packages[0]');

const ARGS = ['-y', `${entry.identifier}@${entry.version}`];

/** The env block of the README quick start; the client ID is a placeholder. */
const ENV = {
  X_MCP_AUTH_MODE: 'oauth2',
  X_MCP_CLIENT_ID: 'your-oauth2-client-id',
  X_MCP_POLICY: 'read-only',
  X_MCP_CREDIT_BUDGET: '5.00',
  X_MCP_BUDGET_MODE: 'hard',
};

/** Goose drops the value of `env=NAME=text` and asks the user for it; the text is only a label. */
const GOOSE_ENV = { X_MCP_CLIENT_ID: 'OAuth 2.0 client ID of your X app' };

const server = { command: 'npx', args: ARGS, env: ENV };
const enc = encodeURIComponent;
const base64 = enc(Buffer.from(JSON.stringify(server)).toString('base64'));

const EXPECTED: Record<string, string> = {
  'VS Code': `https://vscode.dev/redirect?url=${enc(
    `vscode:mcp/install?${enc(JSON.stringify({ name: 'x', ...server }))}`,
  )}`,
  Cursor: `https://cursor.com/install-mcp?name=x&config=${base64}`,
  'LM Studio': `https://lmstudio.ai/install-mcp?name=x&config=${base64}`,
  Goose: `https://goose-docs.ai/extension?${[
    'cmd=npx',
    ...ARGS.map((arg) => `arg=${enc(arg)}`),
    'id=x',
    'name=x',
    `description=${enc('X MCP server')}`,
    ...Object.entries(GOOSE_ENV).map(([name, label]) => `env=${enc(`${name}=${label}`)}`),
  ].join('&')}`,
};

/** Every Markdown link in the file that opens an installer, whatever its label. */
function installLinks(file: string): string[] {
  return [...read(file).matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1] ?? '')
    .filter(
      (url) =>
        /^(vscode|vscode-insiders|cursor|lmstudio|goose):/.test(url) ||
        /^https:\/\/(insiders\.)?vscode\.dev\/redirect/.test(url) ||
        /\/install-mcp\/?\?|\/extension\/?\?/.test(url),
    );
}

function decode(link: string): Install {
  const url = new URL(link);
  if (url.hostname === 'vscode.dev') {
    const target = new URL(url.searchParams.get('url') ?? '');
    assert.equal(`${target.protocol}${target.pathname}`, 'vscode:mcp/install');
    return JSON.parse(decodeURIComponent(target.search.slice(1))) as Install;
  }
  if (url.hostname === 'goose-docs.ai') {
    const env = url.searchParams.getAll('env').map((pair) => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at), pair.slice(at + 1)];
    });
    return {
      name: url.searchParams.get('name'),
      command: url.searchParams.get('cmd'),
      args: url.searchParams.getAll('arg'),
      env: Object.fromEntries(env) as Record<string, unknown>,
    };
  }
  const config = Buffer.from(url.searchParams.get('config') ?? '', 'base64').toString('utf8');
  return {
    ...(JSON.parse(config) as Omit<Install, 'name'>),
    name: url.searchParams.get('name'),
  };
}

for (const file of FILES) {
  test(`INSTALL-1: ${file} has exactly the four expected install links`, () => {
    const wanted = Object.entries(EXPECTED).map(([client, url]) => `[${client}](${url})`);
    assert.deepEqual(
      installLinks(file).sort(),
      Object.values(EXPECTED).sort(),
      `install links in ${file} are stale; paste these:\n${wanted.join('\n')}`,
    );
  });

  test(`INSTALL-2: ${file} install links decode to the server.json package and pin`, () => {
    const links = installLinks(file);
    assert.ok(links.length > 0);
    for (const link of links) {
      const install = decode(link);
      assert.equal(install.name, 'x');
      assert.equal(install.command, 'npx');
      assert.deepEqual(install.args, ARGS);
    }
  });

  test(`INSTALL-3: ${file} install links carry placeholders, never a credential`, () => {
    const declared = new Map(entry.environmentVariables.map((v) => [v.name, v.isSecret === true]));
    const links = installLinks(file);
    assert.ok(links.length > 0);
    for (const link of links) {
      const { env } = decode(link);
      for (const name of Object.keys(env)) {
        assert.equal(declared.get(name), false, `${name} is unknown or secret`);
      }
      // Exact values: anything pasted over a placeholder fails.
      assert.deepEqual(env, new URL(link).hostname === 'goose-docs.ai' ? GOOSE_ENV : ENV);
    }
  });
}
