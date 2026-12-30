// RES-* — MCP resources (queue Q74, docs/07 §40). Every test drives the COMPOSED server over an
// in-memory pair, so the listing is filtered by the real policy wiring, exactly as a client sees
// it. The network is the undici MockAgent with no interceptor: any request would fail loudly,
// so "nothing sent" is enforced, not assumed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client, InMemoryTransport, ProtocolError } from '@modelcontextprotocol/client';
import type { CallToolResult, ReadResourceResult } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { COST_TABLE, priceOf } from '../../src/core/budget.js';
import { DEMO_POSTS } from '../../src/demo/data.js';
import { parseConfig } from '../../src/core/config.js';
import type { LedgerEntry, LedgerStore } from '../../src/core/ledger.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import type { Composition, ComposeOverrides } from '../../src/mcp/compose.js';
import { RESOURCES } from '../../src/mcp/resources.js';
import { composeServer } from '../helpers/compose.js';
import { mockHttp } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const APP_ONLY = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' };
const ALL = [
  'x-mcp://policy',
  'x-mcp://spend',
  'x-mcp://rate-limits',
  'x-mcp://pricing',
  'x-mcp://guide/search-operators',
];
const SEARCH_TOOLS = [
  'x_search_recent',
  'x_search_archive',
  'x_post_counts_recent',
  'x_post_counts_archive',
];

interface Harness {
  readonly client: Client;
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
    { name: 'resources-test', version: '0.0.0' },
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

/** The x-mcp:// resources listed; the skills' `skill://` rows are test/mcp/skills.test.ts's. */
async function listed(h: Harness): Promise<string[]> {
  return (await h.client.listResources()).resources
    .map((resource) => resource.uri)
    .filter((uri) => uri.startsWith('x-mcp://'));
}

function textOf(result: ReadResourceResult, uri: string): string {
  assert.equal(result.contents.length, 1);
  const content = result.contents[0];
  assert.ok(content !== undefined);
  assert.equal(content.uri, uri);
  assert.ok('text' in content, 'a resource is text, never a blob');
  return content.text;
}

async function readJson(h: Harness, uri: string): Promise<Record<string, unknown>> {
  const result = await h.client.readResource({ uri });
  const content = result.contents[0];
  assert.equal(content?.mimeType, 'application/json');
  return JSON.parse(textOf(result, uri)) as Record<string, unknown>;
}

async function rejectsUnknown(h: Harness, uri: string): Promise<void> {
  await assert.rejects(h.client.readResource({ uri }), (error: unknown) => {
    assert.ok(error instanceof ProtocolError, String(error));
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data, { uri });
    return true;
  });
}

function dataOf(result: CallToolResult): unknown {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  return (result.structuredContent as { data: unknown }).data;
}

// --- RES-1: capability and listing ---------------------------------------------------

test('RES-1: the server declares resources without subscribe or listChanged and lists five', async () => {
  const h = await harness();
  assert.deepEqual(h.client.getServerCapabilities()?.resources, {});
  const resources = (await h.client.listResources()).resources.filter((resource) =>
    resource.uri.startsWith('x-mcp://'),
  );
  assert.deepEqual(
    resources.map((resource) => resource.uri),
    ALL,
  );
  for (const resource of resources) {
    assert.match(resource.uri, /^x-mcp:\/\/[a-z/-]+$/);
    assert.ok(resource.name.length > 0 && resource.title !== undefined);
    assert.ok((resource.description ?? '').length > 0);
    assert.ok(resource.mimeType === 'application/json' || resource.mimeType === 'text/markdown');
    const { audience, priority } = resource.annotations ?? {};
    assert.ok(audience !== undefined && audience.length > 0);
    assert.ok(priority !== undefined && priority >= 0 && priority <= 1);
  }
  assert.deepEqual((await h.client.listResourceTemplates()).resourceTemplates, []);
  await h.close();
});

// --- RES-2: local only ---------------------------------------------------------------

test('RES-2: reading every resource sends nothing to X and charges nothing', async () => {
  const h = await harness({ X_MCP_CREDIT_BUDGET: '1', X_MCP_BUDGET_MODE: 'hard' });
  for (let round = 0; round < 2; round += 1) {
    for (const uri of ALL) await h.client.readResource({ uri });
  }
  assert.equal(h.composition.budget.total(), 0);
  assert.deepEqual(h.composition.tracker.status().buckets, []);
  const spend = await readJson(h, 'x-mcp://spend');
  assert.deepEqual(spend.session_budget, {
    spent_usd: 0,
    mode: 'hard',
    limit_usd: 1,
    remaining_usd: 1,
    percent_used: 0,
  });
  await h.close(); // the MockAgent has no interceptor: one request would have thrown
});

// --- RES-3: policy-aware -------------------------------------------------------------

test('RES-3: a denied read:account cell hides policy, spend and rate-limits', async () => {
  const h = await harness({ X_MCP_POLICY_DENY: 'read:account' });
  assert.deepEqual(await listed(h), ['x-mcp://pricing', 'x-mcp://guide/search-operators']);
  for (const uri of ['x-mcp://policy', 'x-mcp://spend', 'x-mcp://rate-limits']) {
    await rejectsUnknown(h, uri);
  }
  await h.close();
});

test('RES-3: the guide is listed only while a search or count tool is allowed', async () => {
  const h = await harness({ X_MCP_POLICY_DENY: 'read:content' });
  assert.ok(!(await listed(h)).includes('x-mcp://guide/search-operators'));
  await rejectsUnknown(h, 'x-mcp://guide/search-operators');
  const pricing = await readJson(h, 'x-mcp://pricing');
  const tools = Object.keys(pricing.tools as Record<string, string>);
  for (const name of SEARCH_TOOLS) assert.ok(!tools.includes(name), name);
  assert.deepEqual(pricing.per_call_usd, {});
  assert.ok(tools.includes('x_auth_status'));
  await h.close();
});

test('RES-3: the tool lists follow tools/list; a hidden tool is not named', async () => {
  const shown = await harness({ X_MCP_POLICY: 'read-only' });
  const shownPolicy = await readJson(shown, 'x-mcp://policy');
  const shownTools = shownPolicy.tools as { name: string; cell: string; allowed: boolean }[];
  const listedTools = (await shown.client.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(
    shownTools.map((tool) => tool.name),
    listedTools,
  );
  const create = shownTools.find((tool) => tool.name === 'x_post_create');
  assert.deepEqual(create, { name: 'x_post_create', cell: 'write:content', allowed: false });
  const shownPricing = await readJson(shown, 'x-mcp://pricing');
  assert.ok(!('x_post_create' in (shownPricing.tools as object)), 'priced only when allowed');
  await shown.close();

  const hidden = await harness({ X_MCP_POLICY: 'read-only', X_MCP_HIDE_DENIED: '1' });
  const hiddenPolicy = await readJson(hidden, 'x-mcp://policy');
  const names = (hiddenPolicy.tools as { name: string }[]).map((tool) => tool.name);
  assert.deepEqual(
    names,
    (await hidden.client.listTools()).tools.map((tool) => tool.name),
  );
  assert.ok(!names.includes('x_post_create'));
  await hidden.close();
});

// --- RES-4: unknown URI --------------------------------------------------------------

test('RES-4: an unknown URI is -32602 with data.uri, never empty contents', async () => {
  const h = await harness();
  for (const uri of ['x-mcp://nope', 'x-mcp://policy/', 'X-MCP://policy', 'file:///etc/passwd']) {
    await rejectsUnknown(h, uri);
  }
  await h.close();
});

// --- RES-5: the same state the tools report ------------------------------------------

test('RES-5: policy and rate-limits match x_auth_status and x_rate_limit_status', async () => {
  const h = await harness({ X_MCP_POLICY: 'publish' });
  const auth = dataOf(await h.client.callTool({ name: 'x_auth_status', arguments: {} })) as {
    policy: { preset: string; cells: Record<string, boolean> };
  };
  const policy = await readJson(h, 'x-mcp://policy');
  assert.equal(policy.preset, auth.policy.preset);
  assert.deepEqual(policy.cells, auth.policy.cells);
  assert.equal(Object.keys(auth.policy.cells).length, 12, 'the description says twelve cells');

  const status = dataOf(
    await h.client.callTool({ name: 'x_rate_limit_status', arguments: {} }),
  ) as { buckets: unknown[] };
  const rates = await readJson(h, 'x-mcp://rate-limits');
  assert.deepEqual(rates.buckets, status.buckets);
  assert.equal(rates.write_limits, undefined);
  await h.close();
});

test('RES-5: rate-limits carries the write caps when they are set', async () => {
  const writes: WriteCountEntry[] = [];
  const h = await harness(
    { X_MCP_WRITE_LIMITS: 'total=10/h', X_MCP_WRITE_COUNTER_FILE: '/nonexistent/counter' },
    {
      writeCounterStore: {
        readNew: () => ({ reset: false, entries: [] }),
        append: (entry) => {
          writes.push(entry);
        },
      },
    },
  );
  const status = dataOf(
    await h.client.callTool({ name: 'x_rate_limit_status', arguments: {} }),
  ) as { write_limits: unknown };
  const rates = await readJson(h, 'x-mcp://rate-limits');
  assert.deepEqual(rates.write_limits, status.write_limits);
  assert.equal(writes.length, 0, 'a read counts no write');
  await h.close();
});

test('RES-5: spend reports the session estimate by tool and the persisted ledger', async () => {
  const lines: LedgerEntry[] = [];
  const store: LedgerStore = {
    readNew: () => ({ reset: false, entries: [] }),
    append: (entry) => {
      lines.push(entry);
    },
  };
  const h = await harness(
    { X_MCP_SPEND_LEDGER_FILE: '/nonexistent/ledger', X_MCP_DAILY_BUDGET: '2' },
    { ledgerStore: store },
  );
  const spend = await readJson(h, 'x-mcp://spend');
  const ledger = spend.spend_ledger as { mode: string; day: { limit_usd?: number } };
  assert.equal(ledger.mode, 'warn');
  assert.equal(ledger.day.limit_usd, 2);
  assert.match(String(spend.note), /spend_ledger keeps the same estimate/);
  assert.equal(lines.length, 0, 'a read persists nothing');
  await h.close();
});

test('RES-5: pricing is the table the budget charges from', async () => {
  const h = await harness({ X_MCP_POLICY: 'publish' });
  const pricing = await readJson(h, 'x-mcp://pricing');
  const classes = pricing.classes as Record<string, { usd: number; per: string }>;
  for (const [cls, usd] of Object.entries(COST_TABLE)) {
    if (cls === 'w:action') {
      assert.equal(classes[cls], undefined, 'the $0 fallback is not a price');
      continue;
    }
    assert.equal(classes[cls]?.usd, usd, cls);
  }
  const create = h.composition.registry.get('x_post_create');
  assert.ok(create !== undefined && typeof create.cost === 'function');
  assert.equal(pricing.url_post_usd, priceOf(create.cost({ text: 'see https://x.com/a' })));
  const tools = pricing.tools as Record<string, string>;
  assert.equal(tools.x_post_create, 'w:post');
  assert.equal(tools.x_like_set, 'w:action');
  assert.equal(tools.x_rate_limit_status, 'local');
  const recent = h.composition.registry.get('x_post_counts_recent');
  const archive = h.composition.registry.get('x_post_counts_archive');
  assert.ok(recent !== undefined && typeof recent.cost === 'string');
  assert.ok(archive !== undefined && typeof archive.cost === 'function');
  assert.deepEqual(pricing.per_call_usd, {
    x_post_counts_recent: priceOf(recent.cost),
    x_post_counts_archive: priceOf(archive.cost({ query: 'example' })),
  });
  assert.match(String(pricing.note), /per_call_usd once per request/);
  const operations = Object.values(pricing.operations as Record<string, number>);
  assert.ok(operations.length > 0 && operations.every((usd) => usd > 0));
  await h.close();
});

// --- RES-6: the guide is the skill ---------------------------------------------------

test('RES-6: the search-operators guide is the body of the shipped search-operators skill', async () => {
  const skill = readFileSync(join(ROOT, 'plugin/skills/search-operators/SKILL.md'), 'utf8');
  const body = skill.replace(/^---\n[\s\S]*?\n---\n\n?/, '').replace(/\n$/, '');
  assert.ok(body.startsWith('# X search operators\n'));
  const h = await harness();
  const uri = 'x-mcp://guide/search-operators';
  const result = await h.client.readResource({ uri });
  assert.equal(result.contents[0]?.mimeType, 'text/markdown');
  assert.equal(textOf(result, uri), body);
  await h.close();
});

test('RES-6: without the skills folder the guide is not listed and reads as unknown', async () => {
  const h = await harness({}, { skillsDir: null });
  assert.deepEqual(await listed(h), ALL.slice(0, 4));
  await rejectsUnknown(h, 'x-mcp://guide/search-operators');
  await h.close();
});

test('RES-6: every resource names a tool that exists', () => {
  const composition = composeServer(parseConfig({ ...APP_ONLY, X_MCP_POLICY: 'publish' }), {
    dispatcher: mockHttp().dispatcher,
  });
  for (const resource of RESOURCES) {
    for (const name of resource.reportedBy) {
      assert.ok(composition.registry.get(name) !== undefined, `${resource.uri}: ${name}`);
    }
  }
});

// --- RES-7: demo mode ----------------------------------------------------------------

test('RES-7: in demo mode every JSON resource says so, and spend follows the demo calls', async () => {
  const h = await harness({ X_MCP_DEMO: '1' });
  const post = DEMO_POSTS[0]?.id ?? '';
  const call = await h.client.callTool({ name: 'x_post_get', arguments: { ids: [post] } });
  const meta = (call.structuredContent as { meta: { session_total_usd: number } }).meta;
  for (const uri of ['x-mcp://policy', 'x-mcp://spend', 'x-mcp://rate-limits', 'x-mcp://pricing']) {
    const body = await readJson(h, uri);
    assert.match(String(body.demo), /^Demo mode: .*nothing was sent to X\.$/);
    assert.ok(!JSON.stringify(body).includes('X_MCP_DEMO'), 'the setting is not named');
  }
  const spend = await readJson(h, 'x-mcp://spend');
  const session = spend.session_budget as { spent_usd: number; by_tool?: Record<string, number> };
  assert.equal(session.spent_usd, meta.session_total_usd);
  assert.deepEqual(Object.keys(session.by_tool ?? {}), ['x_post_get']);
  await h.close();
});

// --- RES-8: protocol revision 2026-07-28 ---------------------------------------------

test('RES-8: a 2026-07-28 client lists and reads; the contents are not cached', async () => {
  const h = await harness({}, {}, true);
  assert.equal(h.client.getNegotiatedProtocolVersion(), '2026-07-28');
  assert.deepEqual(await listed(h), ALL);
  const result = (await h.client.readResource({ uri: 'x-mcp://spend' })) as ReadResourceResult & {
    ttlMs?: number;
    cacheScope?: string;
  };
  assert.ok(JSON.parse(textOf(result, 'x-mcp://spend')));
  assert.equal(result.ttlMs ?? 0, 0);
  assert.ok(result.cacheScope === undefined || result.cacheScope === 'private');
  await rejectsUnknown(h, 'x-mcp://nope');
  await h.close();
});
