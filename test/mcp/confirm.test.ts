// Q18 — human confirmation of writes, end to end through the REAL composition and a real SDK
// client: the question travels as `elicitation/create` (form mode) tied to the `tools/call`,
// an accept sends and charges (CONFIRM-2), a decline / cancel / client error refuses with
// nothing sent or charged (CONFIRM-3), a client without form elicitation is refused or — with
// the `proceed` fallback — run unconfirmed with one warning (CONFIRM-5), and a dry run never
// asks (CONFIRM-6). The network is the undici MockAgent: a send without an interceptor fails
// loudly, so "nothing sent" is enforced, not assumed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ProtocolErrorCode, ProtocolError } from '@modelcontextprotocol/client';
import type { TransportSendOptions } from '@modelcontextprotocol/client';
import type {
  CallToolResult,
  ClientCapabilities,
  ElicitRequest,
  ElicitResult,
  JSONRPCMessage,
} from '@modelcontextprotocol/client';

import type { AuditEvent } from '../../src/core/audit.js';
import { parseConfig } from '../../src/core/config.js';
import { CONFIRM_TIMEOUT_MS } from '../../src/core/confirm.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import type { ComposeOverrides, Composition } from '../../src/mcp/compose.js';
import { supportsFormElicitation } from '../../src/mcp/server.js';
import { composeServer } from '../helpers/compose.js';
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

/** One message a transport sent, with the SDK's per-message send options. */
interface SentMessage {
  readonly message: JSONRPCMessage;
  readonly options?: TransportSendOptions;
}

async function harness(
  env: Record<string, string>,
  capabilities: ClientCapabilities,
  answer?: () => ElicitResult | Promise<ElicitResult>,
  overrides: Pick<ComposeOverrides, 'auditSink' | 'writeCounterStore'> = {},
  wire?: { readonly client: SentMessage[]; readonly server: SentMessage[] },
): Promise<Harness> {
  const mock = mockHttp();
  const warnings: string[] = [];
  const composition = composeServer(
    parseConfig(
      userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_POLICY_ALLOW: 'write:dm', ...env }),
    ),
    {
      dispatcher: mock.dispatcher,
      tokens: userTokenStore(),
      warn: (m) => warnings.push(m),
      ...overrides,
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (wire !== undefined) {
    // Record every message each side sends, with the options the SDK attached to it.
    for (const [transport, log] of [
      [clientTransport, wire.client],
      [serverTransport, wire.server],
    ] as const) {
      const send = transport.send.bind(transport);
      transport.send = (message, options) => {
        log.push(options === undefined ? { message } : { message, options });
        return send(message, options);
      };
    }
  }
  const client = new Client({ name: 'confirm-test', version: '0.0.0' }, { capabilities });
  const asked: ElicitRequest['params'][] = [];
  if (answer !== undefined) {
    client.setRequestHandler('elicitation/create', (request) => {
      asked.push(request.params);
      return answer();
    });
  }
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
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
  return await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  });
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

/** One read of a post; the field list of the query is pinned in test/tools/posts.test.ts. */
function interceptPostGet(mock: MockHttp): void {
  mock.pool
    .intercept({ path: (path) => path.startsWith('/2/tweets?'), method: 'GET' })
    .reply(200, loadFixture<Record<string, unknown>>('posts/two-posts.json'));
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
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'the dialog crashed');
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

test('CONFIRM-11: "after-read" asks only once a read has returned content from X', async () => {
  const h = await harness({ X_MCP_CONFIRM_WRITES: 'after-read' }, FORM, () => ({
    action: 'accept',
    content: {},
  }));
  interceptDm(h.mock);
  const before = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(before.isError, true, text(before));
  assert.equal(h.asked.length, 0);
  interceptPostGet(h.mock);
  const read = await call(h.client, 'x_post_get', { ids: ['1'] });
  assert.notEqual(read.isError, true, text(read));
  interceptDm(h.mock);
  const after = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(after.isError, true, text(after));
  assert.equal(h.asked.length, 1);
  await h.close();
});

test('CONFIRM-11: after a read a client that cannot ask follows the fallback', async () => {
  for (const fallback of ['refuse', 'proceed']) {
    const h = await harness(
      { X_MCP_CONFIRM_WRITES: 'after-read', X_MCP_CONFIRM_FALLBACK: fallback },
      {},
    );
    interceptPostGet(h.mock);
    await call(h.client, 'x_post_get', { ids: ['1'] });
    const charged = h.composition.budget.total();
    if (fallback === 'proceed') interceptDm(h.mock);
    const write = await call(h.client, 'x_dm_send', DM);
    if (fallback === 'proceed') {
      assert.notEqual(write.isError, true, text(write));
    } else {
      assert.equal(errorOf(write).confirmation, 'unavailable');
      assert.doesNotMatch(JSON.stringify(write), /X_MCP|after-read|proceed/);
      assert.equal(h.composition.budget.total(), charged, 'only the read is charged');
    }
    await h.close();
  }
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

// --- Coverage-audit gaps (2026-12-22): CONFIRM-2, CONFIRM-3, CONFIRM-7 ------------------

/** A shared in-memory write counter: the array is the "file". */
function counterStore(
  lines: WriteCountEntry[],
): NonNullable<ComposeOverrides['writeCounterStore']> {
  let offset = 0;
  return {
    readNew: () => {
      const entries = lines.slice(offset);
      offset = lines.length;
      return { reset: false, entries };
    },
    append: (entry) => {
      lines.push(entry);
    },
  };
}

test('CONFIRM-2: the question is related to its tools/call; an accept is counted and audited ok', async () => {
  const wire = { client: [] as SentMessage[], server: [] as SentMessage[] };
  const lines: WriteCountEntry[] = [];
  const events: AuditEvent[] = [];
  const h = await harness(
    { ...CONFIRM_DM, X_MCP_WRITE_LIMITS: 'total=10/h', X_MCP_AUDIT_FILE: '/unused/audit.jsonl' },
    FORM,
    () => ({ action: 'accept', content: {} }),
    { writeCounterStore: counterStore(lines), auditSink: { record: (e) => events.push(e) } },
    wire,
  );
  interceptDm(h.mock);
  const ok = await call(h.client, 'x_dm_send', DM);
  assert.notEqual(ok.isError, true, text(ok));

  const toolCall = wire.client.find(
    (m) => 'method' in m.message && m.message.method === 'tools/call',
  );
  const elicit = wire.server.find(
    (m) => 'method' in m.message && m.message.method === 'elicitation/create',
  );
  assert.ok(toolCall !== undefined && 'id' in toolCall.message);
  assert.ok(elicit !== undefined, 'one elicitation/create went out');
  assert.equal(elicit.options?.relatedRequestId, toolCall.message.id);

  assert.deepEqual(
    lines.map((l) => [l.cell, l.n]),
    [['write:dm', 1]],
  );
  assert.deepEqual(
    events.map((e) => [e.tool, e.outcome, e.cost_usd]),
    [['x_dm_send', 'ok', 0.015]],
  );
  await h.close();
});

test('CONFIRM-3: an unanswered dialog maps to "timeout"; the wait is 5 minutes', async (t) => {
  assert.equal(CONFIRM_TIMEOUT_MS, 5 * 60 * 1000);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  let settledEarly: boolean | undefined;
  // The client never answers: the SDK's own request timer has to end the wait.
  const h = await harness(CONFIRM_DM, FORM, () => {
    setImmediate(() => {
      t.mock.timers.tick(CONFIRM_TIMEOUT_MS - 1);
      setImmediate(() => {
        settledEarly = settled;
        t.mock.timers.tick(1);
      });
    });
    return new Promise<never>(() => undefined);
  });
  const result = await h.client.callTool(
    { name: 'x_dm_send', arguments: DM },
    { timeout: 2 * CONFIRM_TIMEOUT_MS }, // the outer call must outlive the dialog
  );
  settled = true;
  assert.equal(settledEarly, false, 'the dialog must stay open until the full wait is over');
  const error = errorOf(result); // no interceptor: nothing sent
  assert.equal(error.kind, 'policy');
  assert.equal(error.fix, 'agent');
  assert.equal(error.confirmation, 'timeout');
  assert.match(error.message, /within 5 minutes/);
  assert.match(error.message, /Nothing was sent or charged/);
  assert.equal(h.composition.budget.total(), 0);
  await h.close();
});

test('CONFIRM-7: a concurrent spend that exhausts the hard cap while the dialog is open still refuses after accept', async () => {
  const peer: { client?: Client } = {};
  const h = await harness(
    { ...CONFIRM_DM, X_MCP_CREDIT_BUDGET: '0.02', X_MCP_BUDGET_MODE: 'hard' },
    FORM,
    async () => {
      // While the human reads the question, another (unconfirmed) write spends $0.015.
      assert.ok(peer.client !== undefined);
      const other = await call(peer.client, 'x_post_create', { text: 'concurrent' });
      assert.notEqual(other.isError, true, text(other));
      return { action: 'accept', content: {} };
    },
  );
  peer.client = h.client;
  h.mock.pool
    .intercept({ path: '/2/tweets', method: 'POST', body: '{"text":"concurrent"}' })
    .reply(201, { data: { id: '1900000000000000111', text: 'concurrent' } });
  // The quote at question time fits ($0.015 of $0.02); after the accept it no longer does.
  const error = errorOf(await call(h.client, 'x_dm_send', DM)); // no DM interceptor queued
  assert.equal(error.kind, 'budget');
  assert.equal(h.asked.length, 1, 'the human was asked once');
  assert.equal(h.composition.budget.total(), 0.015, 'only the concurrent post was charged');
  await h.close();
});

test('CONFIRM-2/DM-5: the question names the attached media_id of a DM', async () => {
  const h = await harness(CONFIRM_DM, FORM, () => ({ action: 'accept', content: {} }));
  h.mock.pool
    .intercept({
      path: '/2/dm_conversations/with/777/messages',
      method: 'POST',
      body: '{"attachments":[{"media_id":"1880000000000000001"}]}',
    })
    .reply(201, loadFixture<Record<string, unknown>>('dm/send-created.json'));
  const ok = await call(h.client, 'x_dm_send', {
    participant: '777',
    media_id: '1880000000000000001',
  });
  assert.notEqual(ok.isError, true, text(ok));
  const params = h.asked[0];
  assert.ok(params !== undefined);
  assert.match(params.message, /^media_id: "1880000000000000001"$/m);
  assert.doesNotMatch(params.message, /^text:/m);
  await h.close();
});
