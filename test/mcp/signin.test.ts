// Q23 — in-session sign-in end to end through the REAL composition and a real SDK client
// (docs/07 §27 SIGNIN-*): the link travels as `elicitation/create` (URL mode), the redirect
// reaches the loopback handler, the tokens go to the store and the waiting call is sent with
// them. The network is the undici MockAgent: a request without an interceptor fails loudly, so
// "nothing sent" is enforced, not assumed. Only the listener's socket is replaced.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {} from '@modelcontextprotocol/client';
import type {
  CallToolResult,
  ClientCapabilities,
  ElicitResult,
} from '@modelcontextprotocol/client';

import type { LoopbackListen, LoopbackRequest } from '../../src/api/oauth2/signin.js';
import { parseConfig } from '../../src/core/config.js';
import type { WriteCountEntry } from '../../src/core/writerate.js';
import { SIGN_IN_PORT } from '../../src/mcp/compose.js';
import type { ComposeOverrides } from '../../src/mcp/compose.js';
import { supportsUrlElicitation } from '../../src/mcp/server.js';
import { composeServer } from '../helpers/compose.js';
import { inMemoryTokenStore, mockHttp, userContextEnv } from '../helpers/index.js';
import type { MockHttp } from '../helpers/index.js';

const URL_MODE: ClientCapabilities = { elicitation: { url: {} } };
const POST = { text: 'hello' };

interface Asked {
  mode?: string | undefined;
  url: string;
  elicitationId: string;
  message: string;
}

async function harness(
  options: {
    env?: Record<string, string>;
    capabilities?: ClientCapabilities;
    /** The human: gets the shown link and the browser's way back to the listener. */
    human?: (asked: Asked, redirect: (query: string) => void) => ElicitResult;
    overrides?: ComposeOverrides;
  } = {},
) {
  const mock = mockHttp();
  const store = inMemoryTokenStore(null);
  const lines: string[] = [];
  const bound: { host: string; port: number }[] = [];
  let open = 0;
  let onRequest: ((request: LoopbackRequest) => void) | undefined;
  const listen: LoopbackListen = (host, port, handler) => {
    bound.push({ host, port });
    open += 1;
    onRequest = handler;
    return Promise.resolve({
      port,
      close: () => {
        open -= 1;
        return Promise.resolve();
      },
    });
  };
  const pages: string[] = [];
  const redirect = (query: string): void => {
    onRequest?.({
      url: `/callback?${query}`,
      respond: (_status, body) => {
        pages.push(body);
      },
    });
  };
  const composition = composeServer(
    parseConfig(userContextEnv({ X_MCP_POLICY: 'publish', X_MCP_SIGN_IN: '1', ...options.env })),
    {
      dispatcher: mock.dispatcher,
      tokens: store,
      listen,
      logSink: (line) => lines.push(line),
      ...options.overrides,
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: 'signin-test', version: '0.0.0' },
    { capabilities: options.capabilities ?? URL_MODE },
  );
  const asked: Asked[] = [];
  const completed: string[] = [];
  if (options.human !== undefined) {
    const human = options.human;
    client.setRequestHandler('elicitation/create', (request) => {
      const params = request.params as Asked;
      asked.push(params);
      return human(params, redirect);
    });
  }
  client.setNotificationHandler('notifications/elicitation/complete', (note) => {
    completed.push(note.params.elicitationId);
  });
  await Promise.all([
    client.connect(clientTransport),
    composition.createServer().connect(serverTransport),
  ]);
  return {
    client,
    composition,
    mock,
    store,
    lines,
    bound,
    asked,
    completed,
    pages,
    listening: () => open,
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

function errorOf(result: CallToolResult): { kind: string; message: string; sign_in?: string } {
  assert.equal(result.isError, true);
  const block = result.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return (JSON.parse(block.text) as { error: ReturnType<typeof errorOf> }).error;
}

function interceptToken(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/oauth2/token',
      method: 'POST',
      body: (body) => /grant_type=authorization_code/.test(body) && /code=the-code/.test(body),
    })
    .reply(200, {
      access_token: 'fresh-access',
      refresh_token: 'fresh-refresh',
      expires_in: 7200,
      token_type: 'bearer',
    });
}

function interceptPost(mock: MockHttp): void {
  mock.pool
    .intercept({
      path: '/2/tweets',
      method: 'POST',
      headers: { authorization: 'Bearer fresh-access' },
    })
    .reply(201, { data: { id: '1', text: 'hello' } });
}

/** Opens the link and approves: the browser comes back with the code and the same state. */
const approve = (asked: Asked, redirect: (query: string) => void): ElicitResult => {
  const state = new URL(asked.url).searchParams.get('state') ?? '';
  setImmediate(() => {
    redirect(`code=the-code&state=${encodeURIComponent(state)}`);
  });
  return { action: 'accept' };
};

test('SIGNIN-2: the call shows the X link, stores the tokens and is then sent with them', async () => {
  const h = await harness({ human: approve });
  interceptToken(h.mock);
  interceptPost(h.mock);
  const result = await call(h.client, 'x_post_create', POST);
  assert.notEqual(result.isError, true, JSON.stringify(result.content));

  assert.equal(h.asked.length, 1);
  const asked = h.asked[0];
  assert.ok(asked !== undefined);
  assert.equal(asked.mode, 'url');
  const url = new URL(asked.url);
  assert.equal(url.host, 'x.com');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    `http://127.0.0.1:${String(SIGN_IN_PORT)}/callback`,
  );
  assert.deepEqual(h.bound, [{ host: '127.0.0.1', port: SIGN_IN_PORT }]);
  assert.equal(h.listening(), 0, 'the listener is closed');
  assert.deepEqual(h.completed, [asked.elicitationId]);
  assert.match(h.pages[0] ?? '', /return to your MCP client/);
  assert.equal((await h.store.load())?.access_token, 'fresh-access');
  await h.close();
});

test('SIGNIN-7: no secret, code or token reaches the client or the log', async () => {
  const h = await harness({ human: approve, env: { X_MCP_CLIENT_SECRET: 'app-secret' } });
  interceptToken(h.mock);
  interceptPost(h.mock);
  const result = await call(h.client, 'x_post_create', POST);
  const seen = JSON.stringify([result, h.asked, h.lines, h.pages]);
  for (const secret of ['app-secret', 'the-code', 'fresh-access', 'fresh-refresh', 'verifier=']) {
    assert.ok(!seen.includes(secret), secret);
  }
  await h.close();
});

test('SIGNIN-4: a declined link refuses — nothing sent, charged or stored', async () => {
  const h = await harness({ human: () => ({ action: 'decline' }) });
  const error = errorOf(await call(h.client, 'x_post_create', POST));
  assert.equal(error.kind, 'auth');
  assert.equal(error.sign_in, 'declined');
  assert.equal(h.listening(), 0);
  assert.equal(await h.store.load(), null);
  assert.deepEqual(h.completed, []);
  await h.close();
});

test('SIGNIN-4: a denial on the X page and a busy port are "failed"', async () => {
  const denied = await harness({
    human: (asked, redirect) => {
      const state = new URL(asked.url).searchParams.get('state') ?? '';
      setImmediate(() => {
        redirect(`error=access_denied&state=${encodeURIComponent(state)}`);
      });
      return { action: 'accept' };
    },
  });
  assert.equal(errorOf(await call(denied.client, 'x_post_create', POST)).sign_in, 'failed');
  await denied.close();

  const busy = await harness({
    human: approve,
    overrides: { listen: () => Promise.reject(new Error('EADDRINUSE')) },
  });
  const error = errorOf(await call(busy.client, 'x_post_create', POST));
  assert.equal(error.sign_in, 'failed');
  assert.match(error.message, /127\.0\.0\.1:8371/);
  assert.equal(busy.asked.length, 0);
  await busy.close();
});

test('SIGNIN-4: callbacks without the right state are ignored; the real redirect still signs in', async () => {
  const h = await harness({
    human: (asked, redirect) => {
      setImmediate(() => {
        redirect('error=access_denied');
        redirect('code=evil-code&state=forged');
        approve(asked, redirect);
      });
      return { action: 'accept' };
    },
  });
  interceptToken(h.mock);
  interceptPost(h.mock);
  const result = await call(h.client, 'x_post_create', POST);
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  const logged = h.lines.join('\n');
  assert.equal(logged.match(/state does not match/g)?.length, 1, 'reported once');
  assert.ok(!logged.includes('evil-code') && !logged.includes('forged'));
  await h.close();
});

test('SIGNIN-4: tokens that cannot be stored refuse the call', async () => {
  const store = inMemoryTokenStore(null);
  const h = await harness({
    human: approve,
    overrides: {
      tokens: { ...store, persist: () => Promise.reject(new Error('EROFS')) },
    },
  });
  interceptToken(h.mock);
  const error = errorOf(await call(h.client, 'x_post_create', POST));
  assert.equal(error.sign_in, 'failed');
  assert.match(error.message, /could not be persisted/);
  await h.close();
});

test('SIGNIN-3: without URL elicitation, or with the option off, the usual sign-in error stands', async () => {
  for (const options of [
    { capabilities: { elicitation: {} } },
    { capabilities: { elicitation: { form: {} } } },
    { capabilities: {} },
    { env: { X_MCP_SIGN_IN: '0' }, human: approve },
  ]) {
    const h = await harness(options);
    const error = errorOf(await call(h.client, 'x_post_create', POST));
    assert.equal(error.kind, 'auth');
    assert.equal(error.sign_in, undefined);
    assert.match(error.message, /authorize/);
    assert.deepEqual(h.bound, []);
    await h.close();
  }
});

test('SIGNIN-3: x_auth_status, local-only tools and dry runs never ask', async () => {
  const h = await harness({ human: approve });
  for (const [name, args] of [
    ['x_auth_status', {}],
    ['x_rate_limit_status', {}],
    ['x_post_create', { ...POST, dry_run: true }],
  ] as const) {
    const result = await call(h.client, name, args);
    assert.notEqual(result.isError, true, name);
  }
  assert.equal(h.asked.length, 0);
  await h.close();
});

test('SIGNIN-6: a call refused by policy or by the hard cap never asks', async () => {
  const policy = await harness({ human: approve, env: { X_MCP_POLICY: 'read-only' } });
  assert.equal(errorOf(await call(policy.client, 'x_post_create', POST)).kind, 'policy');
  assert.equal(policy.asked.length, 0);
  await policy.close();

  const budget = await harness({
    human: approve,
    env: { X_MCP_CREDIT_BUDGET: '0.001', X_MCP_BUDGET_MODE: 'hard' },
  });
  assert.equal(errorOf(await call(budget.client, 'x_post_create', POST)).kind, 'budget');
  assert.equal(budget.asked.length, 0);
  await budget.close();
});

test('SIGNIN-4: a declined sign-in hands the write-rate slot back', async () => {
  const lines: WriteCountEntry[] = [];
  let offset = 0;
  const h = await harness({
    human: () => ({ action: 'decline' }),
    env: { X_MCP_WRITE_LIMITS: 'total=1/h' },
    overrides: {
      writeCounterStore: {
        readNew: () => {
          const entries = lines.slice(offset);
          offset = lines.length;
          return { reset: false, entries };
        },
        append: (entry) => {
          lines.push(entry);
        },
      },
    },
  });
  // The cap is one write per hour: the second call reaches the human only if the first one
  // did not count.
  for (let asked = 1; asked <= 2; asked += 1) {
    assert.equal(errorOf(await call(h.client, 'x_post_create', POST)).sign_in, 'declined');
    assert.equal(h.asked.length, asked);
  }
  await h.close();
});

test('SIGNIN-6: the sign-in comes before the write confirmation', async () => {
  const order: string[] = [];
  const h = await harness({
    env: { X_MCP_CONFIRM_WRITES: 'all' },
    capabilities: { elicitation: { url: {}, form: {} } },
    human: (asked, redirect) => {
      order.push(asked.mode ?? 'form');
      return asked.mode === 'url' ? approve(asked, redirect) : { action: 'accept', content: {} };
    },
  });
  interceptToken(h.mock);
  interceptPost(h.mock);
  const result = await call(h.client, 'x_post_create', POST);
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  assert.deepEqual(order, ['url', 'form']);
  await h.close();
});

test('supportsUrlElicitation: only an explicit url capability counts', () => {
  assert.equal(supportsUrlElicitation(undefined), false);
  assert.equal(supportsUrlElicitation({ elicitation: {} }), false);
  assert.equal(supportsUrlElicitation({ elicitation: { form: {} } }), false);
  assert.equal(supportsUrlElicitation(URL_MODE), true);
});
