// Q18 — human confirmation of writes, end to end through the REAL composition and a real SDK
// client: the question travels as `elicitation/create` (form mode) tied to the `tools/call`,
// an accept sends and charges (CONFIRM-2), a decline / cancel / client error refuses with
// nothing sent or charged (CONFIRM-3), a client without form elicitation is refused or — with
// the `proceed` fallback — run unconfirmed with one warning (CONFIRM-5), and a dry run never
// asks (CONFIRM-6). The network is the undici MockAgent: a send without an interceptor fails
// loudly, so "nothing sent" is enforced, not assumed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type {
  CallToolResult,
  ClientCapabilities,
  ElicitRequest,
  ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';

import { parseConfig } from '../../src/core/config.js';
import { composeServer } from '../../src/mcp/compose.js';
import type { Composition } from '../../src/mcp/compose.js';
import { supportsFormElicitation } from '../../src/mcp/server.js';
import { loadFixture, mockHttp, userContextEnv, userTokenStore } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

interface Harness {
  readonly client: Client;
  readonly composition: Composition;
  readonly mock: MockHttp;
  readonly asked: ElicitRequest['params'][];
  readonly warnings: string[];
  close(): Promise<void>;
}

async function harness(
  env: Record<string, string>,
  capabilities: ClientCapabilities,
  answer?: () => ElicitResult,
): Promise<Harness> {
  const mock = mockHttp();
  const warnings: string[] = [];
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...env }),
    ),
    { dispatcher: mock.dispatcher, tokens: userTokenStore(), warn: (m) => warnings.push(m) },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'confirm-test', version: '0.0.0' }, { capabilities });
  const asked: ElicitRequest['params'][] = [];
  if (answer !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, (request) => {
      asked.push(request.params);
      return answer();
    });
  }
  await Promise.all([client.connect(clientTransport), composition.server.connect(serverTransport)]);
  return {
    client,
    composition,
    mock,
    asked,
    warnings,
    close: async () => {
      mock.assertDone();
      await client.close();
      await mock.close();
    },
  };
}

async function call(client: Client, name: string, args: object): Promise<CallToolResult> {
  return (await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  })) as CallToolResult;
}

function text(result: CallToolResult): string {
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return block.text;
}

function errorOf(result: CallToolResult): {
  kind: string;
  message: string;
  fix: string;
  cell?: string;
  confirmation?: string;
} {
  assert.equal(result.isError, true);
  return (JSON.parse(text(result)) as { error: ReturnType<typeof errorOf> }).error;
}

function interceptDm(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"text":"hello"}',
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
}

const DM = { participant: '777', text: 'hello' };
const FORM: ClientCapabilities = { elicitation: { form: {} } };
const CONFIRM_DM = { X_MCP_CONFIRM_WRITES: 'write:dm' };

test('CONFIRM-2: an accepted form elicitation sends and charges; the question is a field-less form', async () => {
  const h = await harness(CONFIRM_DM, FORM, () => ({ action: 'accept', content: {} }));
  interceptDm(h.mock);
  const ok = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(ok.isError, true, text(ok));
  assert.ok(h.composition.budget.total() > 0, 'the accepted send is charged');
  assert.equal(h.asked.length, 1);
  const params = h.asked[0];
  assert.ok(params !== undefined && params.mode === 'form');
  assert.deepEqual(params.requestedSchema, { type: 'object', properties: {} });
  assert.match(params.message, /^Confirm a write to X \(Twitter\): x_dm_send \(write:dm\)\./);
  assert.match(params.message, /^participant: "777"$/m);
  assert.match(params.message, /^text: "hello"$/m);
  await h.close();
});

for (const [label, answer, confirmation] of [
  ['decline', (): ElicitResult => ({ action: 'decline' }), 'declined'],
  ['cancel', (): ElicitResult => ({ action: 'cancel' }), 'cancelled'],
  [
    'a client error',
    (): ElicitResult => {
      throw new McpError(ErrorCode.InternalError, 'the dialog crashed');
    },
    'failed',
  ],
] as const) {
  test(`CONFIRM-3: ${label} refuses with confirmation "${confirmation}" — nothing sent or charged`, async () => {
    const h = await harness(CONFIRM_DM, FORM, answer);
    const refused = await call(h.client, 'x_dm_send', DM); // no interceptor: a send fails loudly
    const error = errorOf(refused);
    assert.equal(error.kind, 'policy');
    assert.equal(error.cell, 'write:dm');
    assert.equal(error.confirmation, confirmation);
    assert.match(error.message, /Nothing was sent or charged/);
    assert.equal(h.composition.budget.total(), 0);
    await h.close();
  });
}

test('CONFIRM-5: a client without form elicitation is refused by default — nothing sent or charged', async () => {
  for (const capabilities of [{}, { elicitation: { url: {} } }] as ClientCapabilities[]) {
    const h = await harness(CONFIRM_DM, capabilities);
    const error = errorOf(await call(h.client, 'x_dm_send', DM));
    assert.equal(error.kind, 'policy');
    assert.equal(error.fix, 'operator');
    assert.equal(error.confirmation, 'unavailable');
    assert.equal(h.composition.budget.total(), 0);
    assert.deepEqual(h.warnings, []);
    await h.close();
  }
});

test('CONFIRM-5: with X_MCP_CONFIRM_FALLBACK=proceed such a client runs the write, warned once', async () => {
  const h = await harness({ ...CONFIRM_DM, X_MCP_CONFIRM_FALLBACK: 'proceed' }, {});
  interceptDm(h.mock);
  const ok = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(ok.isError, true, text(ok));
  assert.equal(h.warnings.filter((w) => /WITHOUT confirmation/.test(w)).length, 1);
  await h.close();
});

test('CONFIRM-6: a dry run and an uncovered write never ask', async () => {
  const h = await harness({ X_MCP_CONFIRM_WRITES: 'write:content' }, FORM, () => ({
    action: 'decline',
  }));
  const dry = await call(h.client, 'x_post_create', { text: 'hello', dry_run: true });
  assert.notEqual(dry.isError, true, text(dry));
  interceptDm(h.mock);
  const dm = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(dm.isError, true, text(dm));
  assert.deepEqual(h.asked, []);
  await h.close();
});

test('CONFIRM-9: form elicitation is detected from the declared client capabilities', () => {
  assert.equal(supportsFormElicitation(undefined), false);
  assert.equal(supportsFormElicitation({}), false);
  assert.equal(supportsFormElicitation({ elicitation: {} }), true, 'pre-mode {} means form');
  assert.equal(supportsFormElicitation({ elicitation: { form: {} } }), true);
  assert.equal(supportsFormElicitation({ elicitation: { url: {} } }), false);
  assert.equal(supportsFormElicitation({ elicitation: { form: {}, url: {} } }), true);
});
