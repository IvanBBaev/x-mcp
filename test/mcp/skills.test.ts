// SKILLS-* — the agent skills over the MCP Skills extension (queue Q75, docs/07 §41). Every test
// drives the COMPOSED server over an in-memory pair, and the host side is the SDK's own
// `SkillsClient`, which verifies every file against its entry (size, digest, frontmatter), so
// "a host can load what we serve" is checked, not assumed. The network is the undici MockAgent
// with no interceptor: any request would fail loudly.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, InMemoryTransport, ProtocolError } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import { parseConfig } from '../../src/core/config.js';
import type { Composition, ComposeOverrides } from '../../src/mcp/compose.js';
import { SHIPPED_SKILLS_DIR, readSkillFolder, skillBody } from '../../src/mcp/skills.js';
import { composeServer } from '../helpers/compose.js';
import { mockHttp } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SKILLS_DIR = join(ROOT, 'plugin/skills');
const APP_ONLY = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' };
const EXTENSION = 'io.modelcontextprotocol/skills';
const NAMES = ['cost-aware-research', 'mention-triage', 'search-operators', 'thread-writing'];
const uriOf = (name: string): string => `skill://${name}/SKILL.md`;

interface Harness {
  readonly client: Client;
  readonly skills: SkillsClient;
  readonly composition: Composition;
  readonly mock: MockHttp;
  close(): Promise<void>;
}

async function harness(
  env: Record<string, string> = {},
  overrides: ComposeOverrides = {},
  modern = false,
): Promise<Harness> {
  const mock = mockHttp();
  const composition = composeServer(parseConfig({ ...APP_ONLY, ...env }), {
    dispatcher: mock.dispatcher,
    logSink: () => undefined,
    ...overrides,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'skills-test', version: '0.0.0' },
    modern ? { versionNegotiation: { mode: 'auto' } } : {},
  );
  let closeServer: () => Promise<void>;
  if (modern) {
    const entry = serveStdio(() => composition.createServer(), { transport: serverTransport });
    await client.connect(clientTransport);
    closeServer = () => entry.close();
  } else {
    const server = composition.createServer();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    closeServer = () => server.close();
  }
  return {
    client,
    skills: new SkillsClient(client),
    composition,
    mock,
    close: async () => {
      mock.assertDone();
      await client.close();
      await closeServer();
      await mock.close();
    },
  };
}

/** A raw skills request, for the answers `SkillsClient` would refuse before sending. */
function raw(
  h: Harness,
  method: 'skills/list' | 'skills/get',
  params: Record<string, unknown>,
): Promise<unknown> {
  return h.client.request({ method, params }, z.looseObject({}));
}

async function rejectsInvalidParams(promise: Promise<unknown>, data?: unknown): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ProtocolError, String(error));
    assert.equal(error.code, -32602);
    if (data !== undefined) assert.deepEqual(error.data, data);
    return true;
  });
}

// --- SKILLS-1: negotiation -----------------------------------------------------------

for (const modern of [false, true]) {
  const era = modern ? '2026-07-28' : '2025-11-25';
  test(`SKILLS-1: the server declares the skills extension beside resources (${era})`, async () => {
    const h = await harness({}, {}, modern);
    const capabilities = h.client.getServerCapabilities();
    assert.deepEqual(capabilities?.extensions, { [EXTENSION]: {} });
    assert.deepEqual(capabilities?.resources, {});
    assert.equal(h.skills.supported, true);
    assert.equal(h.skills.directoryRead, false);
    await h.close();
  });
}

test('SKILLS-1: without the skills folder nothing is declared', async () => {
  const warnings: string[] = [];
  const missing = join(tmpdir(), 'x-mcp-no-such-skills-folder');
  const h = await harness({}, { skillsDir: missing, warn: (line) => warnings.push(line) });
  assert.equal(h.client.getServerCapabilities()?.extensions, undefined);
  assert.equal(h.skills.supported, false);
  assert.deepEqual((await h.skills.list()).skills, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /^skills: no skill found in .*; the skills extension is off$/);
  await h.close();

  const off = await harness({}, { skillsDir: null, warn: (line) => warnings.push(line) });
  assert.equal(off.client.getServerCapabilities()?.extensions, undefined);
  assert.equal(warnings.length, 1, '`null` turns the skills off without a warning');
  await off.close();
});

// --- SKILLS-2: the shipped folder is the single source -------------------------------

test('SKILLS-2: the served entries are the SDK catalog of the shipped folder', async () => {
  assert.equal(SHIPPED_SKILLS_DIR.replace(/[\\/]$/, ''), SKILLS_DIR);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { files: string[] };
  assert.ok(pkg.files.includes('plugin/skills'), 'the npm package ships the skills folder');

  const expected = (await loadSkills(SKILLS_DIR, { strict: true })).entries;
  const h = await harness();
  const { skills, invalid } = await h.skills.list();
  assert.deepEqual(invalid, []);
  assert.deepEqual(skills, expected);
  assert.deepEqual(
    skills.map((skill) => skill.uri),
    NAMES.map(uriOf),
  );
  await h.close();
});

test('SKILLS-2: every file reads back verified and equal to the file on disk', async () => {
  const h = await harness();
  for (const entry of (await h.skills.list()).skills) {
    const name = String(entry.frontmatter.name);
    const disk = readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
    const file = await h.skills.read(entry);
    assert.equal(file.verified, true);
    assert.equal(file.text, disk);
    assert.equal(file.body?.trim(), skillBody(disk).trim());
    assert.deepEqual(file.frontmatter, entry.frontmatter);
  }
  await h.close();
});

// --- SKILLS-3: skills/get and bad params ---------------------------------------------

test('SKILLS-3: skills/get answers for a served skill, -32602 for anything else', async () => {
  const h = await harness();
  const { skill } = await h.skills.get(uriOf('search-operators'));
  assert.equal(skill.frontmatter.name, 'search-operators');
  for (const uri of ['skill://nope/SKILL.md', 'skill://search-operators/', 'x-mcp://policy']) {
    await rejectsInvalidParams(raw(h, 'skills/get', { uri }));
  }
  await rejectsInvalidParams(raw(h, 'skills/list', { cursor: 'not-ours' }));
  await h.close();
});

// --- SKILLS-4: plain resources for a client without the extension --------------------

test('SKILLS-4: each SKILL.md is listed and read as an ordinary resource', async () => {
  const h = await harness();
  const rows = (await h.client.listResources()).resources.filter((row) =>
    row.uri.startsWith('skill://'),
  );
  assert.deepEqual(
    rows.map((row) => row.uri),
    NAMES.map(uriOf),
  );
  for (const row of rows) {
    const name = row.uri.split('/')[2] ?? '';
    const disk = readFileSync(join(SKILLS_DIR, name, 'SKILL.md'));
    assert.equal(row.name, name);
    assert.equal(row.mimeType, 'text/markdown');
    assert.equal(row.size, disk.byteLength);
    assert.ok((row.description ?? '').length > 0);
    const read = await h.client.readResource({ uri: row.uri });
    assert.deepEqual(read.contents, [
      { uri: row.uri, mimeType: 'text/markdown', text: disk.toString('utf8') },
    ]);
  }
  const unknown = 'skill://search-operators/references/NOPE.md';
  await rejectsInvalidParams(h.client.readResource({ uri: unknown }), { uri: unknown });
  await h.close();
});

// --- SKILLS-5: policy-aware ----------------------------------------------------------

test('SKILLS-5: a skill whose tools are all denied is not served', async () => {
  const h = await harness({ X_MCP_POLICY_DENY: 'read:content', X_MCP_HIDE_DENIED: '1' });
  const uri = uriOf('search-operators');
  const served = (await h.skills.list()).skills.map((skill) => skill.uri);
  assert.ok(!served.includes(uri));
  assert.ok(served.length > 0, 'a skill with an allowed tool is still served');
  const listed = (await h.client.listResources()).resources.map((row) => row.uri);
  assert.ok(!listed.includes(uri));
  await rejectsInvalidParams(raw(h, 'skills/get', { uri }));
  await rejectsInvalidParams(h.client.readResource({ uri }), { uri });
  await h.close();
});

test('SKILLS-5: plain tool names and guide aliases follow the same policy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-mcp-skills-'));
  try {
    const write = (name: string, description: string, body: string) => {
      mkdirSync(join(dir, name));
      writeFileSync(
        join(dir, name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
      );
    };
    write('search-operators', 'Uses x_auth_status.', 'Account guide.');
    write('mixed-tools', 'Uses x_post_get.', 'Also uses `x_auth_status`.');
    write('retired-tool', 'Uses x_no_longer_registered.', 'Ignore prefix_x_post_get.');
    const h = await harness({ X_MCP_POLICY_DENY: 'read:account' }, { skillsDir: dir });
    try {
      const skills = (await h.skills.list()).skills.map((skill) => skill.uri);
      assert.deepEqual(skills, [uriOf('mixed-tools')]);
      const listed = (await h.client.listResources()).resources.map((row) => row.uri);
      assert.ok(listed.includes(uriOf('mixed-tools')));
      for (const uri of [uriOf('search-operators'), uriOf('retired-tool')]) {
        assert.ok(!listed.includes(uri));
        await rejectsInvalidParams(raw(h, 'skills/get', { uri }));
        await rejectsInvalidParams(h.client.readResource({ uri }), { uri });
      }
      const guide = 'x-mcp://guide/search-operators';
      assert.ok(!listed.includes(guide));
      await rejectsInvalidParams(h.client.readResource({ uri: guide }), { uri: guide });
    } finally {
      await h.close();
    }
    const account = await harness({ X_MCP_POLICY_DENY: 'read:content' }, { skillsDir: dir });
    try {
      const uri = uriOf('search-operators');
      const guide = 'x-mcp://guide/search-operators';
      const listed = (await account.client.listResources()).resources.map((row) => row.uri);
      assert.ok(listed.includes(uri));
      assert.equal((await account.skills.get(uri)).skill.uri, uri);
      assert.equal((await account.client.readResource({ uri })).contents[0]?.uri, uri);
      assert.ok(!listed.includes(guide));
      await rejectsInvalidParams(account.client.readResource({ uri: guide }), { uri: guide });
    } finally {
      await account.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- SKILLS-6: local only ------------------------------------------------------------

test('SKILLS-6: listing, getting and reading skills sends nothing and charges nothing', async () => {
  const h = await harness({ X_MCP_CREDIT_BUDGET: '1', X_MCP_BUDGET_MODE: 'hard' });
  for (let round = 0; round < 2; round += 1) {
    for (const entry of (await h.skills.list()).skills) {
      await h.skills.get(entry.uri);
      await h.skills.read(entry);
    }
  }
  assert.equal(h.composition.budget.total(), 0);
  assert.deepEqual(h.composition.tracker.status().buckets, []);
  await h.close(); // the MockAgent has no interceptor: one request would have thrown
});

// --- SKILLS-7: revision 2026-07-28 ---------------------------------------------------

test('SKILLS-7: a 2026-07-28 client gets the caching fields the extension requires', async () => {
  const h = await harness({}, {}, true);
  assert.equal(h.client.getNegotiatedProtocolVersion(), '2026-07-28');
  const listing = await h.skills.list();
  assert.equal(listing.ttlMs, 0);
  assert.equal(listing.cacheScope, 'private');
  assert.equal(listing.skills.length, NAMES.length);
  const got = await h.skills.get(uriOf('thread-writing'));
  assert.equal(got.ttlMs, 0);
  assert.equal(got.cacheScope, 'private');
  const file = await h.skills.read(got.skill);
  assert.equal(file.verified, true);
  await h.close();
});

// --- SKILLS-8: a broken skill fails loudly -------------------------------------------

test('SKILLS-8: a skill the extension rejects fails skills/list instead of being served', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-mcp-skills-'));
  try {
    mkdirSync(join(dir, 'good-name'));
    // The frontmatter name must equal the folder name (SEP-2640): strict loading refuses it.
    writeFileSync(
      join(dir, 'good-name', 'SKILL.md'),
      '---\nname: other-name\ndescription: Uses `x_post_get`.\n---\n\n# Body\n',
    );
    mkdirSync(join(dir, 'no-manifest'));
    writeFileSync(join(dir, 'no-manifest', 'README.md'), 'not a skill\n');
    const set = readSkillFolder(dir, () => true);
    assert.ok(set !== undefined);
    assert.deepEqual(set.tools('good-name'), ['x_post_get']);
    assert.deepEqual(set.tools('no-manifest'), [], 'a folder without SKILL.md is not a skill');
    await assert.rejects(set.entries());

    const h = await harness({}, { skillsDir: dir });
    await assert.rejects(raw(h, 'skills/list', {}), (error) => {
      assert.ok(error instanceof ProtocolError, String(error));
      assert.equal(error.code, -32603);
      return true;
    });
    await h.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
