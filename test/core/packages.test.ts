// PKG-* — tool packages off by default (queue Q84, ADR 0005, docs/07 §43). The parser and the
// partition are pure; the refusal is the registry's; the composed server proves the standard
// surface does not move. The parser and partition cases inject a catalog; the shipped one
// holds `communities` (Q88, test/tools/communities.test.ts), `dm-extras` (Q89,
// test/tools/dm-extras.test.ts) and `lists-extras` (Q90, test/tools/lists-extras.test.ts).

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

import { parseConfig } from '../../src/core/config.js';
import { XError } from '../../src/core/errors.js';
import {
  OPT_IN_PACKAGES,
  STANDARD_PACKAGES,
  gateByPackage,
  packageNotEnabledError,
  parsePackages,
} from '../../src/core/packages.js';
import type { ToolPackage } from '../../src/core/packages.js';
import { createRegistry } from '../../src/core/registry.js';
import type { RegistryDeps } from '../../src/core/registry.js';
import type { EndpointInvoker } from '../../src/core/tooldef.js';
import { dmTools } from '../../src/tools/dm.js';
import { postsTools } from '../../src/tools/posts.js';
import { composeServer } from '../helpers/compose.js';
import { makePorts, mockHttp } from '../helpers/index.js';

const APP_ONLY = {
  X_MCP_AUTH_MODE: 'app-only',
  X_MCP_BEARER_TOKEN: 'AAAA',
  X_MCP_AVAILABILITY: 'pilot,premium-user,enterprise',
};

/** Throws a fatal config error whose message matches `pattern`. */
function assertFatal(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (err: unknown) => err instanceof Error && pattern.test(err.message));
}

/** The gates are never reached by a name that is not registered (the listing asks the policy). */
const unreachable = (): never => {
  throw new Error('a gate ran for a tool that is not registered');
};
const NO_HTTP: EndpointInvoker = { send: unreachable };
const DEPS: RegistryDeps = {
  policy: { preset: 'full', hideDenied: false, isAllowed: () => true, denyError: unreachable },
  budget: { check: unreachable, reserve: unreachable },
  rateLimit: { preflight: unreachable },
};

async function rejected(p: Promise<unknown>): Promise<XError> {
  try {
    await p;
  } catch (err) {
    assert.ok(XError.is(err), `expected an XError, got ${String(err)}`);
    return err;
  }
  assert.fail('expected the call to reject');
}

test('PKG-1: the parser takes all or opt-in names and refuses standard and unknown names', () => {
  const optIn = ['communities', 'spaces'];
  assert.deepEqual(parsePackages('all', optIn), { packages: ['communities', 'spaces'] });
  assert.deepEqual(parsePackages(' spaces , communities,spaces ', optIn), {
    packages: ['spaces', 'communities'],
  });
  assert.deepEqual(parsePackages(' , ', optIn), { error: 'X_MCP_PACKAGES has no entries' });
  assert.deepEqual(parsePackages('all,spaces', optIn), {
    error: 'X_MCP_PACKAGES is "all" or a list of opt-in packages, not both',
  });
  assert.deepEqual(parsePackages('posts', optIn), {
    error:
      'X_MCP_PACKAGES entry "posts" is a standard package, which is always on; the setting only ' +
      'adds opt-in packages (communities, spaces)',
  });
  assert.deepEqual(parsePackages('trends', optIn), {
    error: 'X_MCP_PACKAGES entry "trends" is not "all" or an opt-in package (communities, spaces)',
  });
  // The shipped catalog, and the error lists it.
  assert.deepEqual(OPT_IN_PACKAGES, ['communities', 'dm-extras', 'lists-extras']);
  assert.deepEqual(parsePackages('all'), {
    packages: ['communities', 'dm-extras', 'lists-extras'],
  });
  assert.match(
    (parsePackages('spaces') as { error: string }).error,
    /not "all" or an opt-in package \(communities, dm-extras, lists-extras\)/,
  );
});

test('PKG-1: X_MCP_PACKAGES is off when blank, takes all, and a bad value stops startup', () => {
  for (const env of [{}, { X_MCP_PACKAGES: '' }, { X_MCP_PACKAGES: '  ' }]) {
    assert.equal(Object.hasOwn(parseConfig(env), 'packages'), false);
  }
  const all = parseConfig({ X_MCP_PACKAGES: ' all ' });
  assert.deepEqual(all.packages, ['communities', 'dm-extras', 'lists-extras']);
  assert.deepEqual(all.warnings, []);
  assert.deepEqual(parseConfig({ X_MCP_PACKAGES: 'communities' }).packages, ['communities']);
  assert.deepEqual(parseConfig({ X_MCP_PACKAGES: 'dm-extras' }).packages, ['dm-extras']);
  assert.deepEqual(parseConfig({ X_MCP_PACKAGES: 'lists-extras' }).packages, ['lists-extras']);
  assertFatal(() => parseConfig({ X_MCP_PACKAGES: ',' }), /X_MCP_PACKAGES has no entries/);
  // It only adds: a standard package is not a way to narrow the surface (ADR 0005 Q-2).
  for (const name of STANDARD_PACKAGES) {
    assertFatal(
      () => parseConfig({ X_MCP_PACKAGES: name }),
      new RegExp(`X_MCP_PACKAGES entry "${name}" is a standard package, which is always on`),
    );
  }
  assertFatal(
    () => parseConfig({ X_MCP_PACKAGES: 'spaces' }),
    /X_MCP_PACKAGES entry "spaces" is not "all" or an opt-in package/,
  );
});

test('PKG-2: a standard package is always registered, an opt-in one only when enabled', () => {
  const optIn = ['extra'];
  const packages: ToolPackage[] = [
    { name: 'posts', tools: postsTools },
    { name: 'extra', tools: dmTools },
  ];
  const off = gateByPackage(packages, [], optIn);
  assert.deepEqual(
    off.registered.map((tool) => tool.name),
    postsTools.map((tool) => tool.name),
  );
  assert.deepEqual(
    [...off.notEnabled],
    dmTools.map((tool) => [tool.name, 'extra']),
  );
  const on = gateByPackage(packages, ['extra'], optIn);
  assert.deepEqual(
    on.registered.map((tool) => tool.name),
    [...postsTools, ...dmTools].map((tool) => tool.name),
  );
  assert.equal(on.notEnabled.size, 0);
  // An enabled name that is not a package of this build turns nothing on.
  assert.equal(gateByPackage(packages, ['posts'], optIn).notEnabled.size, dmTools.length);
  assert.throws(
    () => gateByPackage([{ name: 'stray', tools: dmTools }], [], optIn),
    /packages: "stray" is neither a standard nor an opt-in package/,
  );
});

test('PKG-3: a call to a tool of an off package is refused as not enabled, with no unlock hint', async () => {
  const [tool] = dmTools;
  assert.ok(tool !== undefined);
  const registry = createRegistry(postsTools, {
    ...DEPS,
    notEnabled: new Map([[tool.name, 'extra']]),
  });
  assert.equal(registry.get(tool.name), undefined);
  assert.ok(registry.listForMcp().every((entry) => entry.name !== tool.name));

  const err = await rejected(registry.call(tool.name, {}, { ports: makePorts(), http: NO_HTTP }));
  assert.equal(err.kind, 'policy');
  assert.equal(err.fix, 'operator');
  assert.equal(err.retryable, false);
  assert.deepEqual(err.data, { package: 'extra' });
  assert.equal(err.message, packageNotEnabledError(tool.name, 'extra').message);
  assert.match(err.message, /is in the `extra` package, which is not enabled on this server/);
  // SEC-F10: no setting name, command or syntax.
  assert.doesNotMatch(err.message, /X_MCP_|=|x-mcp-ai|npx|all\b/);

  // Any other unknown name keeps the unknown-tool answer.
  const unknown = await rejected(
    registry.call('x_nope', {}, { ports: makePorts(), http: NO_HTTP }),
  );
  assert.equal(unknown.kind, 'validation');
  assert.match(unknown.message, /Unknown tool "x_nope"/);
});

test('PKG-4: the composed server registers the standard packages, and all adds only the opt-in ones', async () => {
  const listed = async (env: Record<string, string>): Promise<string[]> => {
    const mock = mockHttp();
    const composition = composeServer(parseConfig({ ...APP_ONLY, ...env }), {
      dispatcher: mock.dispatcher,
      logSink: () => undefined,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'packages-test', version: '0.0.0' });
    const server = composition.createServer();
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const { tools } = await client.listTools();
      const call = await client.callTool({ name: 'x_not_a_tool', arguments: {} });
      assert.equal(call.isError, true);
      const [block] = call.content as { type: string; text: string }[];
      const body = JSON.parse(block?.text ?? '{}') as { error?: { message?: string } };
      assert.equal(body.error?.message, 'Unknown tool "x_not_a_tool".');
      return tools.map((tool) => tool.name);
    } finally {
      mock.assertDone();
      await client.close();
      await server.close();
      await mock.close();
    }
  };
  const standard = await listed({});
  assert.equal(standard.length, 49);
  assert.ok(postsTools.every((tool) => standard.includes(tool.name)));
  // The standard listing does not move: `all` appends the opt-in tools after it.
  assert.deepEqual(await listed({ X_MCP_PACKAGES: 'all' }), [
    ...standard,
    'x_community_search',
    'x_community_get',
    'x_dm_group_create',
    'x_dm_event_delete',
    'x_list_followers',
  ]);
});
