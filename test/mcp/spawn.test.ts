// Process-level smoke tests for the composition root (T-130): the BUILT `src/index.js` is
// spawned as a child, exactly as an MCP host launches it. Asserted contracts: stdout
// carries ONLY JSON-RPC frames (MCP-1), stdin EOF and SIGTERM exit cleanly (MCP-3), and a
// bad environment produces the single `x-mcp-ai: fatal:` stderr line (CFG-5). One test near
// the bottom goes through the actual `bin/x-mcp-ai.cjs` shim rather than the plain compiled
// entry, at the most verbose log level, per MCP-1's own wording.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Resolves inside the same compiled tree this test runs from (works for any outDir).
const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));
// The real launcher shim, not a build artifact: from the compiled test
// (<outDir>/test/mcp/) three levels up is the repo root.
const BIN = fileURLToPath(new URL('../../../bin/x-mcp-ai.cjs', import.meta.url));

// The config directory of every spawned process: a built server reads the pause flag there, so
// the real one would decide how these tests end.
const CONFIG_HOME = mkdtempSync(join(tmpdir(), 'x-mcp-spawn-config-'));
after(() => fsp.rm(CONFIG_HOME, { recursive: true, force: true }));

/** The inherited env with every X_MCP_* variable stripped, plus the test's own settings. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('X_MCP_')) env[key] = value;
  }
  return { ...env, XDG_CONFIG_HOME: CONFIG_HOME, APPDATA: CONFIG_HOME, ...extra };
}

const VALID_ENV = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' };

function spawnServer(
  args: readonly string[],
  extraEnv: Record<string, string>,
  entry: string = ENTRY,
): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [entry, ...args], { env: cleanEnv(extraEnv) });
  // Watchdog: a hung child must fail the test, not hang the runner forever.
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 60_000);
  watchdog.unref();
  child.once('exit', () => clearTimeout(watchdog));
  return child;
}

function frame(message: object): string {
  return `${JSON.stringify(message)}\n`;
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'spawn-probe', version: '0.0.0' },
  },
};

/** Collect a stream fully into a string (for stderr / non-line assertions). */
function collect(stream: NodeJS.ReadableStream): () => string {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => (buffer += chunk));
  return () => buffer;
}

interface LineReader {
  /** Every line seen so far (for whole-stream purity assertions). */
  readonly lines: string[];
  /** The next line, or null once the stream closed. */
  next(): Promise<string | null>;
}

/**
 * Queueing line reader. NOT a `for await` over readline: breaking out of that loop
 * destroys the interface, which would silently swallow every later frame.
 */
function lineReader(stream: NodeJS.ReadableStream): LineReader {
  const rl = createInterface({ input: stream });
  const lines: string[] = [];
  const queue: string[] = [];
  const waiters: ((line: string | null) => void)[] = [];
  rl.on('line', (line) => {
    lines.push(line);
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter(line);
    else queue.push(line);
  });
  rl.on('close', () => {
    for (const waiter of waiters.splice(0)) waiter(null);
  });
  return {
    lines,
    next() {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

/** Read frames until the response with `id` arrives; fail if the stream ends first. */
async function responseWithId(reader: LineReader, id: number): Promise<Record<string, unknown>> {
  for (;;) {
    const line = await reader.next();
    assert.ok(line !== null, `stdout closed before the id:${id} response arrived`);
    const message = JSON.parse(line) as Record<string, unknown>;
    if (message.id === id) return message;
  }
}

test('MCP-1/MCP-3: stdout carries only JSON-RPC frames and stdin EOF exits cleanly', async () => {
  const child = spawnServer(['serve'], VALID_ENV);
  const stderr = collect(child.stderr);
  const reader = lineReader(child.stdout);

  child.stdin.write(frame(INITIALIZE));
  await responseWithId(reader, 1);
  child.stdin.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  child.stdin.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  const listResponse = (await responseWithId(reader, 2)) as {
    result?: { tools?: unknown[] };
  };
  assert.equal(listResponse.result?.tools?.length, 49, 'tools/list must expose all 49 tools');

  // MCP-3 — closing stdin (host is done) must exit 0 without being killed.
  child.stdin.end();
  const [code, signal] = (await once(child, 'exit')) as [number | null, string | null];
  assert.equal(code, 0);
  assert.equal(signal, null);

  // MCP-1 — every stdout line the server emitted is a well-formed JSON-RPC frame.
  assert.ok(reader.lines.length >= 2);
  for (const line of reader.lines) {
    const message = JSON.parse(line) as { jsonrpc?: string };
    assert.equal(message.jsonrpc, '2.0', `non-protocol bytes on stdout: ${line}`);
  }
  assert.ok(!stderr().includes('fatal'), `unexpected fatal on stderr: ${stderr()}`);
});

test('MCP-1: a round trip through the real CJS bin at the most verbose log level stays stdout-pure', async () => {
  // The test above spawns the compiled entry point directly. MCP-1 specifically names the
  // CJS bin (the shim an MCP host actually launches via `npx x-mcp-ai`) at the most verbose
  // log level — so this one goes through `bin/x-mcp-ai.cjs` with X_MCP_LOG_LEVEL=debug,
  // which a plain-entry spawn can never exercise.
  const child = spawnServer(['serve'], { ...VALID_ENV, X_MCP_LOG_LEVEL: 'debug' }, BIN);
  const stderr = collect(child.stderr);
  const reader = lineReader(child.stdout);

  child.stdin.write(frame(INITIALIZE));
  await responseWithId(reader, 1);
  child.stdin.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  child.stdin.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  await responseWithId(reader, 2);

  child.stdin.end();
  const [code, signal] = (await once(child, 'exit')) as [number | null, string | null];
  assert.equal(code, 0);
  assert.equal(signal, null);

  assert.ok(reader.lines.length >= 2);
  for (const line of reader.lines) {
    const message = JSON.parse(line) as { jsonrpc?: string };
    assert.equal(message.jsonrpc, '2.0', `non-protocol bytes on stdout: ${line}`);
  }
  assert.equal(stderr(), '', `unexpected stderr at debug log level: ${stderr()}`);
});

for (const level of ['silent', 'error']) {
  test(`LOG-11: at ${level} the startup security warnings are written once, other notices are not`, async (t) => {
    const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-log11-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const tokenFile = join(dir, 'tokens.json');
    await fsp.writeFile(tokenFile, '{}');
    await fsp.chmod(tokenFile, 0o644);
    const child = spawnServer(['serve'], {
      X_MCP_AUTH_MODE: 'oauth2',
      X_MCP_CLIENT_ID: 'client',
      X_MCP_TOKEN_FILE: tokenFile,
      X_MCP_BASE_URL: 'https://api.staging.x.com',
      X_MCP_ALLOW_INSECURE_BASE_URL: '1',
      X_MCP_NO_SUCH_VARIABLE: '1',
      X_MCP_LOG_LEVEL: level,
    });
    const stderr = collect(child.stderr);
    const reader = lineReader(child.stdout);
    child.stdin.write(frame(INITIALIZE));
    await responseWithId(reader, 1);
    child.stdin.end();
    await once(child, 'close');

    const messages = stderr()
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { level: string; msg: string }).msg);
    const count = (part: string): number => messages.filter((m) => m.includes(part)).length;
    assert.equal(count(tokenFile), 1, stderr());
    assert.equal(count('non-default X API base URL'), 1);
    assert.equal(count('X_MCP_ALLOW_INSECURE_BASE_URL is enabled'), 1);
    assert.equal(messages.length, 3, 'the unknown-variable notice follows the threshold');
  });
}

test('LOG-10/MCP-1: an X request at debug writes JSON request lines to stderr and nothing to stdout', async () => {
  // A real tools/call whose X request cannot connect (a closed local port behind the dev-only
  // base-URL flag), so the request path runs end to end in a real process: every stdout line
  // stays a JSON-RPC frame, and every stderr line is one JSON record that carries the route
  // template but neither the query nor the configured bearer token.
  const bearer = 'SENTINELspawnBEARER0201';
  const query = 'SENTINELspawnQUERY0202';
  const child = spawnServer(
    ['serve'],
    {
      X_MCP_AUTH_MODE: 'app-only',
      X_MCP_BEARER_TOKEN: bearer,
      X_MCP_BASE_URL: 'https://127.0.0.1:1',
      X_MCP_ALLOW_INSECURE_BASE_URL: '1',
      X_MCP_LOG_LEVEL: 'debug',
    },
    BIN,
  );
  const stderr = collect(child.stderr);
  const reader = lineReader(child.stdout);

  child.stdin.write(frame(INITIALIZE));
  await responseWithId(reader, 1);
  child.stdin.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  child.stdin.write(
    frame({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'x_search_recent', arguments: { query } },
    }),
  );
  await responseWithId(reader, 2);
  child.stdin.end();
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0);

  for (const line of reader.lines) {
    const message = JSON.parse(line) as { jsonrpc?: string };
    assert.equal(message.jsonrpc, '2.0', `non-protocol bytes on stdout: ${line}`);
  }
  const errLines = stderr().trim().split('\n');
  const records = errLines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const requests = records.filter((record) => record.msg === 'X API request');
  assert.ok(requests.length >= 1, `expected a request line, got: ${stderr()}`);
  for (const request of requests) {
    assert.equal(request.path, '/2/tweets/search/recent');
    assert.equal(request.status, null);
    assert.equal(request.level, 'error');
  }
  assert.ok(!stderr().includes(bearer), 'the bearer token reached stderr');
  assert.ok(!stderr().includes(query), 'the search query reached stderr');
});

test('MCP-3: stdin EOF flushes a large buffered response instead of truncating it', async () => {
  // Regression (found by the T-316 compatibility probe). The test above reads each frame as
  // it arrives, which keeps stdout drained and so can never see this: the failure needs a
  // host that writes its requests and closes stdin WITHOUT reading. `tools/list` is ~74 kB —
  // well past a 64 kB pipe buffer — so exiting the moment the server closed used to deliver
  // a frame cut mid-JSON. Measured before the fix: 66,654 of 75,575 bytes, 6 runs out of 6.
  const child = spawnServer(['serve'], VALID_ENV);
  const stdout = collect(child.stdout);

  child.stdin.write(frame(INITIALIZE));
  child.stdin.write(frame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  child.stdin.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  // No read between the write and the EOF — that ordering is the whole point.
  child.stdin.end();

  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0);

  const lines = stdout().trim().split('\n');
  // Every frame must be complete, not merely the last one: a truncated frame is unparseable.
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line), `truncated frame on stdout: ${line.slice(-80)}`);
  }
  const listResponse = lines
    .map((line) => JSON.parse(line) as { id?: number; result?: { tools?: unknown[] } })
    .find((message) => message.id === 2);
  assert.ok(listResponse, 'the tools/list response never reached stdout');
  assert.equal(listResponse.result?.tools?.length, 49);
});

// Windows has no POSIX signals: `child.kill('SIGTERM')` there is an unconditional
// `TerminateProcess`, so the server's handler can never run and the child always dies
// by-signal. Nothing in this repo can change that — the axis asserts a POSIX kernel
// guarantee, so it skips rather than assert a fiction (docs/13 §Windows).
test(
  'MCP-3: SIGTERM after startup exits cleanly with code 0',
  {
    skip: process.platform === 'win32' ? 'win32 kills unconditionally — no SIGTERM handler' : false,
  },
  async () => {
    const child = spawnServer(['serve'], VALID_ENV);
    const reader = lineReader(child.stdout);

    // Wait for the initialize response so the signal lands on a fully-started server.
    child.stdin.write(frame(INITIALIZE));
    await responseWithId(reader, 1);

    child.kill('SIGTERM');
    const [code, signal] = (await once(child, 'exit')) as [number | null, string | null];
    // The handler exits deliberately (process.exit(0)) — NOT death-by-signal.
    assert.equal(code, 0);
    assert.equal(signal, null);
  },
);

test('CFG-5: an invalid environment yields one fatal stderr line, empty stdout, exit 1', async () => {
  const child = spawnServer(['serve'], {
    ...VALID_ENV,
    X_MCP_POLICY: 'no-such-preset',
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);

  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 1);
  assert.equal(stdout(), '', 'stdout must stay protocol-pure even on startup failure (MCP-1)');
  const errLines = stderr().trim().split('\n');
  assert.equal(errLines.length, 1, `expected a single fatal line, got: ${stderr()}`);
  assert.match(errLines[0] ?? '', /^x-mcp-ai: fatal: /);
  assert.match(errLines[0] ?? '', /no-such-preset/);
});

test('CFG-5: an unreadable profiles file whose path holds a newline still yields one fatal line', async () => {
  // The operator path is echoed in the reason, and ENOENT's own message echoes it again;
  // a line break inside it must not split the fatal contract across lines.
  const file = join(tmpdir(), 'x-mcp-no-such\nprofiles.json');
  const child = spawnServer(['serve'], { X_MCP_PROFILES_FILE: file, X_MCP_PROFILE: 'work' });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);

  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 1);
  assert.equal(stdout(), '');
  const errLines = stderr().trim().split('\n');
  assert.equal(errLines.length, 1, `expected a single fatal line, got: ${stderr()}`);
  assert.match(
    errLines[0] ?? '',
    /^x-mcp-ai: fatal: cannot read profiles file ".*x-mcp-no-such profiles\.json"/,
  );
});

test('CFG-5: a profiles file that is not JSON yields one fatal line, empty stdout, exit 1', async (t) => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-profiles-'));
  const file = join(dir, 'profiles.json');
  await fsp.writeFile(file, '{ "work": \n', { mode: 0o600 });
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const child = spawnServer(['serve'], { X_MCP_PROFILES_FILE: file, X_MCP_PROFILE: 'work' });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);

  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 1);
  assert.equal(stdout(), '');
  const errLines = stderr().trim().split('\n');
  assert.equal(errLines.length, 1, `expected a single fatal line, got: ${stderr()}`);
  assert.match(errLines[0] ?? '', /^x-mcp-ai: fatal: profiles file ".*" is not valid JSON — /);
});

test('CFG-5/INT-7: authorize without a token store fails closed with one fatal line', async () => {
  // app-only mode resolves NEITHER backend — no token file and no keychain entry — so the
  // composition root must refuse to start the OAuth flow instead of composing an authorize
  // CLI around a store that cannot persist anything.
  const child = spawnServer(['authorize'], VALID_ENV);
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);

  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 1);
  assert.equal(stdout(), '');
  const errLines = stderr().trim().split('\n');
  assert.equal(errLines.length, 1, `expected a single fatal line, got: ${stderr()}`);
  assert.match(errLines[0] ?? '', /^x-mcp-ai: fatal: authorize needs an OAuth2 token store/);
});

test('CFG-6: a group/other-readable profiles file warns on stderr and still starts', async (t) => {
  // PLAT-2 — there is no POSIX permission model to violate on Windows.
  if (process.platform === 'win32') return t.skip('POSIX permissions only');
  const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-profiles-'));
  const file = join(dir, 'profiles.json');
  // The credential lives IN the profile: CFG-3 refuses a profile selection combined with
  // direct env credentials, so VALID_ENV cannot be reused here.
  const content = JSON.stringify({ work: { auth_mode: 'app-only', bearer_token: 'AAAA' } });
  await fsp.writeFile(file, content, { mode: 0o644 });
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const child = spawnServer(['serve'], { X_MCP_PROFILES_FILE: file, X_MCP_PROFILE: 'work' });
  const stderr = collect(child.stderr);
  const reader = lineReader(child.stdout);

  // A warning is NOT a refusal: the server must reach a working handshake.
  child.stdin.write(frame(INITIALIZE));
  const response = await responseWithId(reader, 1);
  // MCP-1 — the notice went to stderr only; the first stdout line is still a JSON-RPC frame.
  assert.equal(response.jsonrpc, '2.0');
  child.stdin.end();
  await once(child, 'exit');

  // Non-fatal notices are single-line JSON (CFG-5): {"ts","level","msg"}, in that key order.
  assert.match(
    stderr(),
    /^\{"ts":"[^"]+","level":"warn","msg":"[^"]*profiles\.json is readable by group or other/m,
  );
  assert.match(stderr(), /mode 644.*chmod 600/);
});

test('INT-7: doctor runs the real diagnostics CLI and exits 0 on a healthy env', async () => {
  const child = spawnServer(['doctor'], VALID_ENV);
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);

  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0, `stderr: ${stderr()}`);
  assert.match(stdout(), /environment configuration is valid/);
  assert.match(stdout(), /doctor: healthy/);
});

test('Q17 SPEND-1: spend reads the real ledger and audit files, prints totals, writes nothing', async (t) => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-spend-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, 'ledger.jsonl');
  const auditFile = join(dir, 'audit.jsonl');
  const now = Date.now();
  await fsp.writeFile(ledgerFile, `${JSON.stringify({ t: now, u: 0.03 })}\n`, { mode: 0o600 });
  const event = {
    ts: new Date(now).toISOString(),
    tool: 'x_post_create',
    cell: 'write:content',
    outcome: 'ok',
    cost_usd: 0.03,
    pid: 1,
  };
  await fsp.writeFile(auditFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  const before = await fsp.readFile(ledgerFile, 'utf8');

  const child = spawnServer(['spend'], {
    ...VALID_ENV,
    X_MCP_SPEND_LEDGER_FILE: ledgerFile,
    X_MCP_DAILY_BUDGET: '1',
    X_MCP_AUDIT_FILE: auditFile,
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0, `stderr: ${stderr()}`);
  assert.match(stdout(), /Spend ledger \(local estimate, warn mode, UTC\):/);
  assert.match(stdout(), /today \d{4}-\d{2}-\d{2}: \$0\.03 of \$1 \(3%\), \$0\.97 left/);
  assert.match(stdout(), /1 write call \(ok 1, refused 0, failed 0, dry_run 0\), \$0\.03 charged/);
  assert.equal(await fsp.readFile(ledgerFile, 'utf8'), before, 'the ledger is not written');
});

test('Q17 SPEND-1: spend with a configured but absent ledger file does not create it', async (t) => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-spend-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const ledgerFile = join(dir, 'nested', 'ledger.jsonl');
  const child = spawnServer(['spend', '--json'], {
    ...VALID_ENV,
    X_MCP_SPEND_LEDGER_FILE: ledgerFile,
  });
  const stdout = collect(child.stdout);
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout()) as { ledger: { day: { spent_usd: number } }; audit: null };
  assert.equal(parsed.ledger.day.spent_usd, 0);
  assert.equal(parsed.audit, null);
  await assert.rejects(fsp.stat(join(dir, 'nested')), { code: 'ENOENT' });
});

test('Q17 REVOKE-7: revoke under app-only refuses with the single fatal line', async () => {
  const child = spawnServer(['revoke'], VALID_ENV);
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 1);
  assert.equal(stdout(), '');
  assert.match(stderr(), /^x-mcp-ai: fatal: revoke needs an OAuth2 token store/);
});

test('Q17 REVOKE-2: revoke with no stored token sends nothing and exits 0', async (t) => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-revoke-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const child = spawnServer(['revoke'], {
    X_MCP_AUTH_MODE: 'oauth2',
    X_MCP_CLIENT_ID: 'client-123',
    X_MCP_TOKEN_FILE: join(dir, 'tokens.json'),
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0, `stderr: ${stderr()}`);
  assert.equal(stdout(), 'No stored token: nothing to revoke.\n');
});

// MCP revision 2026-07-28 (ADR 0004): every request carries its own envelope, no `initialize`.
const modernRequest = (id: number, method: string, capabilities: object = {}) => ({
  jsonrpc: '2.0',
  id,
  method,
  params: {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'spawn-probe', version: '0.0.0' },
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  },
});

test('MODERN-1/MCP-1: the built server answers a 2026-07-28 client with JSON-RPC frames only', async () => {
  const child = spawnServer(['serve'], VALID_ENV);
  const reader = lineReader(child.stdout);
  child.stdin.write(frame(modernRequest(1, 'server/discover')));
  const discovered = (await responseWithId(reader, 1)) as {
    result?: { supportedVersions?: string[] };
  };
  assert.deepEqual(discovered.result?.supportedVersions, ['2026-07-28']);
  child.stdin.write(frame(modernRequest(2, 'tools/list')));
  const listed = (await responseWithId(reader, 2)) as { result?: { tools?: unknown[] } };
  assert.equal(listed.result?.tools?.length, 49);
  child.stdin.end();
  const [code] = (await once(child, 'exit')) as [number | null];
  assert.equal(code, 0);
  for (const line of reader.lines) {
    assert.equal((JSON.parse(line) as { jsonrpc?: string }).jsonrpc, '2.0');
  }
});

for (const stop of ['stdin EOF', 'SIGTERM'] as const) {
  test(`MODERN-12/MCP-3: ${stop} exits cleanly while a sign-in listener is open`, async (t) => {
    if (stop === 'SIGTERM' && process.platform === 'win32') {
      t.skip('win32 kills unconditionally — no SIGTERM handler');
      return;
    }
    const dir = await fsp.mkdtemp(join(tmpdir(), 'x-mcp-modern-'));
    t.after(() => fsp.rm(dir, { recursive: true, force: true }));
    const child = spawnServer(['serve'], {
      X_MCP_AUTH_MODE: 'oauth2',
      X_MCP_CLIENT_ID: 'placeholder-client',
      X_MCP_POLICY: 'publish',
      X_MCP_SIGN_IN: '1',
      X_MCP_TOKEN_FILE: join(dir, 'tokens.json'),
    });
    const reader = lineReader(child.stdout);
    const request = modernRequest(1, 'tools/call', { elicitation: { url: {} } });
    child.stdin.write(
      frame({
        ...request,
        params: { ...request.params, name: 'x_post_create', arguments: { text: 'hello' } },
      }),
    );
    const { result } = (await responseWithId(reader, 1)) as {
      result?: { resultType?: string; content?: { text?: string }[] };
    };
    if (result?.content?.[0]?.text?.includes('8371') === true) {
      child.kill('SIGKILL');
      t.skip('port 8371 is in use on this machine');
      return;
    }
    assert.equal(result?.resultType, 'input_required');

    if (stop === 'SIGTERM') child.kill('SIGTERM');
    else child.stdin.end();
    const [code, signal] = (await once(child, 'exit')) as [number | null, string | null];
    assert.equal(code, 0);
    assert.equal(signal, null);
  });
}

test('MODERN-12/MCP-3: requests written just before stdin EOF are still answered on 2025-11-25', async () => {
  const child = spawnServer(['serve'], VALID_ENV);
  const reader = lineReader(child.stdout);
  child.stdin.end(
    frame(INITIALIZE) +
      frame({ jsonrpc: '2.0', method: 'notifications/initialized' }) +
      frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  );
  const listed = (await responseWithId(reader, 2)) as { result?: { tools?: unknown[] } };
  assert.equal(listed.result?.tools?.length, 49);
  if (child.exitCode === null) await once(child, 'exit');
  const code = child.exitCode;
  assert.equal(code, 0);
});
