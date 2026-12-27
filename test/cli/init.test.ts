// Tests for the `init` subcommand (Q53, docs/07 §30 INIT-*). Every run works in its own
// temporary home directory; the real one is never read or written.

import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  INIT_CLIENTS,
  configTarget,
  createInitCli,
  planConfig,
  serverEntry,
} from '../../src/cli/init.js';
import type { InitClient, InitDeps } from '../../src/cli/init.js';
import { DEFAULT_SCOPES } from '../../src/cli/authorize.js';
import { fakeClock } from '../helpers/index.js';

const VERSION = '9.8.7';
const SECRET = 'other-server-secret-value';
const posixOnly = { skip: process.platform === 'win32' };

function tempHome(t: TestContext): string {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'x-mcp-init-')));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly prompts: string[];
  readonly doctor: Record<string, string>[];
  readonly authorize: { env: Record<string, string>; args: readonly string[] }[];
}

type Answer = string | (() => string);

async function run(
  home: string,
  rest: readonly string[],
  answers: readonly Answer[] = [],
  deps: Partial<InitDeps> = {},
): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const queue = [...answers];
  const result = {
    prompts: [] as string[],
    doctor: [] as Run['doctor'],
    authorize: [] as Run['authorize'],
  };
  const cli = createInitCli({
    env: {},
    home,
    platform: process.platform,
    version: VERSION,
    interactive: true,
    readLine: (prompt) => {
      result.prompts.push(prompt);
      const next = queue.shift();
      assert.ok(next !== undefined, `unexpected question: ${prompt}`);
      return Promise.resolve(typeof next === 'string' ? next : next());
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    clock: fakeClock(Date.UTC(2026, 11, 26, 12)),
    doctor: (env) => {
      result.doctor.push({ ...env });
      return Promise.resolve(0);
    },
    authorize: (env, args) => {
      result.authorize.push({ env: { ...env }, args });
      return Promise.resolve(0);
    },
    ...deps,
  });
  const code = await cli(rest);
  assert.equal(queue.length, 0, 'every prepared answer was asked for');
  return { code, out: out.join('\n'), err: err.join('\n'), ...result };
}

const cursorFile = (home: string): string => path.join(home, '.cursor', 'mcp.json');

function writeCursor(home: string, text: string): string {
  mkdirSync(path.join(home, '.cursor'), { recursive: true });
  writeFileSync(cursorFile(home), text);
  return cursorFile(home);
}

interface Config {
  mcpServers: Record<string, unknown>;
  [key: string]: unknown;
}
const readJson = (file: string): Config => JSON.parse(readFileSync(file, 'utf8')) as Config;

/** The refusal text of `planConfig`. */
function refusal(text: string): string {
  try {
    planConfig(text, serverEntry('cursor', VERSION));
  } catch (error) {
    return (error as Error).message;
  }
  return assert.fail('expected a refusal');
}

// --- INIT-1: where the file is and what the entry looks like -----------------------------

test('INIT-1: each client maps to its documented config file', () => {
  const at = (
    client: InitClient,
    platform: NodeJS.Platform,
    env: Record<string, string> = {},
    home = '/h',
  ): string => configTarget(client, home, env, platform).file;

  assert.equal(at('claude-code', 'darwin'), '/h/.claude.json');
  assert.equal(at('claude-code', 'linux', { CLAUDE_CONFIG_DIR: '/cfg' }), '/cfg/.claude.json');
  assert.equal(
    at('claude-desktop', 'darwin'),
    '/h/Library/Application Support/Claude/claude_desktop_config.json',
  );
  assert.equal(at('claude-desktop', 'linux'), '/h/.config/Claude/claude_desktop_config.json');
  assert.equal(
    at('claude-desktop', 'win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'C:\\Users\\u'),
    'C:\\Users\\u\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
  );
  assert.equal(at('cursor', 'linux'), '/h/.cursor/mcp.json');
  assert.equal(at('cursor', 'win32', {}, 'C:\\Users\\u'), 'C:\\Users\\u\\.cursor\\mcp.json');
  assert.equal(at('vscode', 'linux'), '/h/.copilot/mcp-config.json');
  assert.equal(at('vscode', 'linux', { COPILOT_HOME: '/cop' }), '/cop/mcp-config.json');
  assert.equal(at('vscode', 'linux', { COPILOT_HOME: '' }), '/h/.copilot/mcp-config.json');
});

test('INIT-1: every entry pins the version, is read-only and holds no credential', () => {
  const ids: Record<InitClient, string> = {
    'claude-code': '${X_MCP_CLIENT_ID}',
    'claude-desktop': 'your-oauth2-client-id',
    cursor: '${env:X_MCP_CLIENT_ID}',
    vscode: '${X_MCP_CLIENT_ID}',
  };
  for (const client of INIT_CLIENTS) {
    const { type, tools, ...rest } = serverEntry(client, VERSION);
    assert.deepEqual(rest, {
      command: 'npx',
      args: ['-y', `x-mcp-ai@${VERSION}`],
      env: {
        X_MCP_AUTH_MODE: 'oauth2',
        X_MCP_CLIENT_ID: ids[client],
        X_MCP_POLICY: 'read-only',
        X_MCP_CREDIT_BUDGET: '5.00',
        X_MCP_BUDGET_MODE: 'hard',
      },
    });
    assert.equal(type, client === 'claude-desktop' ? undefined : 'stdio');
    assert.deepEqual(tools, client === 'vscode' ? ['*'] : undefined);
  }
});

// --- INIT-2: the checklist ---------------------------------------------------------------

test('INIT-2: the X app checklist names the app type, the callback URL and every scope', async (t) => {
  const r = await run(tempHome(t), ['--client', 'cursor', '--dry-run']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Native App/);
  assert.match(r.out, /http:\/\/127\.0\.0\.1:8371\/callback/);
  for (const scope of DEFAULT_SCOPES) assert.ok(r.out.includes(scope), scope);
});

// --- INIT-3: a new file ------------------------------------------------------------------

test('INIT-3: a missing config is created private, after a yes', posixOnly, async (t) => {
  const home = tempHome(t);
  const r = await run(home, ['--client', 'cursor'], ['y', 'n'], {
    env: { X_MCP_CLIENT_ID: 'abc' },
  });
  assert.equal(r.code, 0);
  assert.deepEqual(readJson(cursorFile(home)), {
    mcpServers: { x: serverEntry('cursor', VERSION) },
  });
  assert.equal(statSync(cursorFile(home)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.join(home, '.cursor')), ['mcp.json'], 'no backup, no temp');
});

test('INIT-3: the change is shown before the question, and anything but yes writes nothing', async (t) => {
  for (const answer of ['', 'n', 'yep']) {
    const home = tempHome(t);
    const r = await run(home, ['--client=cursor'], [answer]);
    assert.equal(r.code, 0);
    assert.match(r.out, /\+ {3}"command": "npx"/);
    assert.match(r.out, /Nothing was written/);
    assert.equal(r.doctor.length, 0);
    assert.deepEqual(readdirSync(home), []);
  }
});

// --- INIT-4: merging ---------------------------------------------------------------------

const EXISTING = `{
    "zeta": 1.0,
    "mcpServers": {
        "b": { "command": "b", "env": { "TOKEN": "${SECRET}" } },
        "a": {"command":"a", "args": ["}", "\\"x\\": {"]}
    },
    "alpha": [1,   2]
}
`;

test(
  'INIT-4: other servers keep their bytes, order and place; a backup is kept',
  posixOnly,
  async (t) => {
    const home = tempHome(t);
    const file = writeCursor(home, EXISTING);
    chmodSync(file, 0o640);
    const r = await run(home, ['--client', 'cursor', '--yes'], [], { interactive: false });
    assert.equal(r.code, 0);

    const text = readFileSync(file, 'utf8');
    const cut = EXISTING.indexOf('\n    },\n    "alpha"');
    assert.ok(text.startsWith(EXISTING.slice(0, cut)));
    assert.ok(text.endsWith(EXISTING.slice(cut)));
    assert.match(text, /\n {8}"x": \{\n {12}"type": "stdio",/);
    assert.deepEqual(Object.keys(readJson(file).mcpServers), ['b', 'a', 'x']);
    assert.equal(statSync(file).mode & 0o777, 0o640, 'the mode is kept');

    const names = readdirSync(path.join(home, '.cursor')).sort();
    assert.deepEqual(names, ['mcp.json', 'mcp.json.x-mcp-backup-20261226T120000000Z']);
    const backup = path.join(home, '.cursor', names[1] ?? '');
    assert.equal(readFileSync(backup, 'utf8'), EXISTING);
    assert.equal(statSync(backup).mode & 0o777, 0o600);
  },
);

test('INIT-4: values of other servers are never printed', async (t) => {
  const home = tempHome(t);
  const file = writeCursor(home, EXISTING);
  const good = await run(home, ['--client', 'cursor', '--dry-run']);
  writeFileSync(file, EXISTING.replace('"alpha"', 'alpha'));
  const bad = await run(home, ['--client', 'cursor', '--yes']);
  for (const r of [good, bad]) assert.ok(!(r.out + r.err).includes(SECRET));
});

test('INIT-4: every layout keeps the rest of the document', () => {
  const entry = serverEntry('cursor', VERSION);
  const texts = [
    '{}',
    '{\n}\n',
    '{"a":1}',
    '{"mcpServers":{}}',
    '{"mcpServers":{"o":{"command":"o"}},"n":-1.5e3}',
    '{\n\t"mcpServers": {\n\t\t"o": {}\n\t}\n}\n',
    '{\r\n  "a": "\\\\",\r\n  "mcpServers": {}\r\n}\r\n',
    '{\n  "a": {"mcpServers": {"x": 1}},\n  "b": [true, null, "]"]\n}',
    '{\n"mcpServers": {\n"o": {}\n}\n}',
    '{ "mcp\\u0053ervers": { "o": [] } }',
    ' \n{ "a" : 1 , "mcpServers" : { "o" : 2 } } ',
  ];
  for (const text of texts) {
    const plan = planConfig(text, entry);
    assert.ok(plan.kind === 'add', text);
    const before = JSON.parse(text) as Partial<Config>;
    const after = JSON.parse(plan.text) as Config;
    assert.deepEqual(after, { ...before, mcpServers: { ...before.mcpServers, x: entry } }, text);
    assert.deepEqual(
      Object.keys(after).filter((k) => k in before),
      Object.keys(before),
      text,
    );
    if (text.includes('\r\n')) assert.ok(!/[^\r]\n/.test(plan.text), 'CRLF is kept');
  }
});

// --- INIT-5: files that are left alone ---------------------------------------------------

test('INIT-5: a file of another shape is refused and stays as it was', async (t) => {
  const cases: [string, RegExp][] = [
    ['', /not valid JSON/],
    ['{ "mcpServers": {}, // note\n}', /not valid JSON/],
    ['[]', /not a JSON object/],
    ['{"mcpServers":[]}', /not an object/],
    ['{"mcpServers":{},"mcpServers":{}}', /more than one/],
    ['{"mcpServers":{"x":{"command":"other"}}}', /another server named "x"/],
    ['{"mcpServers":{"x":null}}', /another server named "x"/],
  ];
  for (const [text, reason] of cases) {
    assert.match(refusal(text), reason);
    const home = tempHome(t);
    const file = writeCursor(home, text);
    const r = await run(home, ['--client', 'cursor', '--yes']);
    assert.equal(r.code, 1);
    assert.match(r.err, reason);
    assert.match(r.out, /The entry to add by hand/);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.deepEqual(readdirSync(path.join(home, '.cursor')), ['mcp.json']);
    assert.equal(r.doctor.length, 0);
  }
});

test('INIT-5: bytes that are not UTF-8 are refused', async (t) => {
  const home = tempHome(t);
  const file = writeCursor(home, '');
  const bytes = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]);
  writeFileSync(file, bytes);
  const r = await run(home, ['--client', 'cursor', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.err, /not valid UTF-8/);
  assert.deepEqual(readFileSync(file), bytes);
});

// --- INIT-6: only the known location -----------------------------------------------------

test('INIT-6: symlinks and non-files are refused', posixOnly, async (t) => {
  const elsewhere = tempHome(t);
  writeFileSync(path.join(elsewhere, 'mcp.json'), '{}');

  const linkedDir = tempHome(t);
  symlinkSync(elsewhere, path.join(linkedDir, '.cursor'));
  const linkedFile = tempHome(t);
  mkdirSync(path.join(linkedFile, '.cursor'));
  symlinkSync(path.join(elsewhere, 'mcp.json'), cursorFile(linkedFile));
  const directory = tempHome(t);
  mkdirSync(cursorFile(directory), { recursive: true });
  const fileAsDir = tempHome(t);
  writeFileSync(path.join(fileAsDir, '.cursor'), '');

  for (const [home, reason] of [
    [linkedDir, /symbolic link/],
    [linkedFile, /symbolic link/],
    [directory, /not a regular file/],
    [fileAsDir, /not a directory/],
  ] as const) {
    const r = await run(home, ['--client', 'cursor', '--yes']);
    assert.equal(r.code, 1);
    assert.match(r.err, reason);
  }
  assert.equal(readFileSync(path.join(elsewhere, 'mcp.json'), 'utf8'), '{}');
  assert.ok(lstatSync(cursorFile(linkedFile)).isSymbolicLink());
});

test('INIT-6: no argument sets a path, and a base that is not absolute is refused', async (t) => {
  const home = tempHome(t);
  for (const args of [['--path', '/tmp/f'], ['/tmp/f'], ['--client'], ['--client', '../x']]) {
    const r = await run(home, args);
    assert.equal(r.code, 1);
    assert.match(r.err, /usage: x-mcp-ai init/);
  }
  const relative = await run(home, ['--client', 'vscode', '--yes'], [], {
    env: { COPILOT_HOME: 'rel' },
  });
  assert.equal(relative.code, 1);
  assert.match(relative.err, /not an absolute path/);
  const noAppData = await run(home, ['--client', 'claude-desktop'], [], { platform: 'win32' });
  assert.equal(noAppData.code, 1);
  assert.match(noAppData.err, /APPDATA is not set/);
  assert.deepEqual(readdirSync(home), []);
});

// --- INIT-7: idempotent ------------------------------------------------------------------

test('INIT-7: a second run changes nothing', async (t) => {
  const home = tempHome(t);
  await run(home, ['--client', 'cursor', '--yes'], [], { interactive: false });
  const text = readFileSync(cursorFile(home), 'utf8');
  const again = await run(home, ['--client', 'cursor'], [], { version: '9.9.0' });
  assert.equal(again.code, 0);
  assert.match(again.out, /Already configured as "x"/);
  assert.match(again.out, /pins x-mcp-ai@9\.8\.7; this command is 9\.9\.0/);
  assert.equal(readFileSync(cursorFile(home), 'utf8'), text);
  assert.deepEqual(readdirSync(path.join(home, '.cursor')), ['mcp.json']);
  assert.equal(again.doctor.length, 1);
});

test('INIT-7: this server is recognised under any name and in any form', () => {
  const entries = [
    { command: 'npx', args: ['-y', 'x-mcp-ai'] },
    { command: 'node', args: ['/src/x-mcp/build/src/index.js'] },
    { command: 'C:\\x-mcp\\bin\\x-mcp-ai.cjs' },
  ];
  for (const entry of entries) {
    const plan = planConfig(
      JSON.stringify({ mcpServers: { twitter: entry } }),
      serverEntry('cursor', VERSION),
    );
    assert.deepEqual(plan, { kind: 'present', key: 'twitter', entry });
  }
  const other = JSON.stringify({ mcpServers: { o: { command: 'npx', args: ['netflix-mcp'] } } });
  assert.equal(planConfig(other, serverEntry('cursor', VERSION)).kind, 'add');
});

// --- INIT-8: the file changes while the human decides ------------------------------------

test('INIT-8: a file that changed, appeared or vanished during the question is not written', async (t) => {
  const changed = tempHome(t);
  const file = writeCursor(changed, '{}');
  const a = await run(
    changed,
    ['--client', 'cursor'],
    [
      () => {
        writeFileSync(file, '{"new":1}');
        return 'y';
      },
    ],
  );
  assert.equal(a.code, 1);
  assert.match(a.err, /changed in the meantime/);
  assert.equal(readFileSync(file, 'utf8'), '{"new":1}');

  const appeared = tempHome(t);
  const b = await run(
    appeared,
    ['--client', 'cursor'],
    [
      () => {
        writeCursor(appeared, '{"new":1}');
        return 'y';
      },
    ],
  );
  assert.equal(b.code, 1);
  assert.equal(readFileSync(cursorFile(appeared), 'utf8'), '{"new":1}');

  const vanished = tempHome(t);
  const gone = writeCursor(vanished, '{}');
  const c = await run(
    vanished,
    ['--client', 'cursor'],
    [
      () => {
        rmSync(gone);
        return 'y';
      },
    ],
  );
  assert.equal(c.code, 1);
  assert.ok(!existsSync(gone));
});

test('INIT-8: a file error is one line without a stack', posixOnly, async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root ignores the mode');
    return;
  }
  const home = tempHome(t);
  writeCursor(home, '{}');
  chmodSync(path.join(home, '.cursor'), 0o500);
  const r = await run(home, ['--client', 'cursor', '--yes']);
  chmodSync(path.join(home, '.cursor'), 0o700);
  assert.equal(r.code, 1);
  assert.equal(r.err, 'x-mcp-ai init: file error EACCES');
  assert.equal(readFileSync(cursorFile(home), 'utf8'), '{}');
});

// --- INIT-9: without a terminal ----------------------------------------------------------

test('INIT-9: without a terminal nothing is asked, and --yes is needed to write', async (t) => {
  const home = tempHome(t);
  const deps = { interactive: false };
  const noClient = await run(home, [], [], deps);
  assert.equal(noClient.code, 1);
  assert.match(noClient.err, /--client/);
  const noYes = await run(home, ['--client', 'cursor'], [], deps);
  assert.equal(noYes.code, 1);
  assert.match(noYes.err, /--yes/);
  assert.deepEqual(readdirSync(home), []);
  const yes = await run(home, ['--client', 'cursor', '--yes'], [], {
    ...deps,
    env: { X_MCP_CLIENT_ID: 'abc' },
  });
  assert.equal(yes.code, 0);
  assert.equal(yes.authorize.length, 0, '--yes does not start a sign-in');
  assert.match(yes.out, /npx -y x-mcp-ai@9\.8\.7 authorize --port 8371/);
});

test('INIT-9: with a terminal the client is asked for, by number or name', async (t) => {
  for (const answer of ['3', 'cursor']) {
    const home = tempHome(t);
    const r = await run(home, ['--yes'], [answer]);
    assert.equal(r.code, 0);
    assert.ok(existsSync(cursorFile(home)));
  }
  const r = await run(tempHome(t), [], ['9']);
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown client "9"/);
});

// --- INIT-10: doctor and authorize -------------------------------------------------------

test('INIT-10: doctor gets the entry settings, without references and placeholders', async (t) => {
  for (const client of INIT_CLIENTS) {
    const home = tempHome(t);
    const r = await run(home, ['--client', client, '--yes'], [], { env: { APPDATA: home } });
    assert.deepEqual(r.doctor, [
      {
        X_MCP_AUTH_MODE: 'oauth2',
        X_MCP_POLICY: 'read-only',
        X_MCP_CREDIT_BUDGET: '5.00',
        X_MCP_BUDGET_MODE: 'hard',
      },
    ]);
    assert.equal(r.authorize.length, 0, 'no client id, no sign-in offer');
    assert.equal(r.code, 0);
  }
});

test('INIT-10: a yes signs in on the registered port and its exit code counts', async (t) => {
  const calls: (readonly string[])[] = [];
  const r = await run(tempHome(t), ['--client', 'cursor', '--yes'], ['y'], {
    env: { X_MCP_CLIENT_ID: 'abc' },
    authorize: (_env, args) => {
      calls.push(args);
      return Promise.resolve(1);
    },
  });
  assert.deepEqual(calls, [['--port', '8371']]);
  assert.equal(r.code, 1);
});

test('INIT-10: a failing doctor ends without a sign-in offer', async (t) => {
  const r = await run(tempHome(t), ['--client', 'cursor', '--yes'], [], {
    env: { X_MCP_CLIENT_ID: 'abc' },
    doctor: () => Promise.resolve(1),
  });
  assert.equal(r.code, 1);
  assert.equal(r.authorize.length, 0);
});

test('INIT-10: an existing app-only entry needs no sign-in', async (t) => {
  const home = tempHome(t);
  writeCursor(
    home,
    JSON.stringify({
      mcpServers: {
        x: {
          command: 'npx',
          args: ['x-mcp-ai'],
          env: { X_MCP_AUTH_MODE: 'app-only', PATH: '/p', X_MCP_N: 1 },
        },
      },
    }),
  );
  const r = await run(home, ['--client', 'cursor']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.doctor, [{ X_MCP_AUTH_MODE: 'app-only' }]);
  assert.match(r.out, /Not needed/);
});
