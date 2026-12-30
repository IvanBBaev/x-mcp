// Tests for cli/doctor (T-205, WP-2.2, OPS-F9): env validation via parseConfig with
// remediation text and masked secrets (CFG-5), paths & permissions reporting (SEC-T13, T1,
// PLAT-2), lock leftovers (AUTH-5), the synced-storage warning (CFG-9), the resolved
// auth+policy matrix print reusing core/policy (POL-2), the opt-in connectivity GET
// through the injected http callable, and the 0/1 exit-code contract.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createDoctorCli } from '../../src/cli/doctor.js';
import type { DoctorDeps, DoctorFs, DoctorHttpGet, DoctorStat } from '../../src/cli/doctor.js';
import { POLICY_CELLS } from '../../src/core/tooldef.js';
import { fakeClock } from '../helpers/fakes.js';

// --- Fake dependency assembly ------------------------------------------------------------

interface FakeFile {
  readonly kind?: DoctorStat['kind'];
  readonly mode?: number;
  readonly mtimeMs?: number;
  readonly content?: string;
}

interface FakeDepsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly files?: Readonly<Record<string, FakeFile>>;
  readonly platform?: NodeJS.Platform;
  readonly http?: DoctorHttpGet;
  readonly nowMs?: number;
  readonly execArgv?: readonly string[];
  readonly loadGrant?: DoctorDeps['loadGrant'];
  readonly policyScopes?: DoctorDeps['policyScopes'];
}

interface FakeDoctor {
  readonly deps: DoctorDeps;
  readonly outLines: readonly string[];
  readonly errLines: readonly string[];
  readonly httpCalls: readonly string[];
  readonly stdout: () => string;
}

function makeDeps(opts: FakeDepsOptions = {}): FakeDoctor {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const httpCalls: string[] = [];
  const files = opts.files ?? {};

  const fs: DoctorFs = {
    stat: (p) => {
      const entry = files[p];
      if (entry === undefined) return Promise.resolve(null);
      return Promise.resolve({
        kind: entry.kind ?? 'file',
        ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
        ...(entry.mtimeMs !== undefined ? { mtimeMs: entry.mtimeMs } : {}),
      });
    },
    readFile: (p) => {
      const entry = files[p];
      if (entry?.content === undefined) return Promise.reject(new Error(`ENOENT: ${p}`));
      return Promise.resolve(entry.content);
    },
  };

  const inner: DoctorHttpGet = opts.http ?? (() => Promise.resolve({ status: 200 }));
  const http: DoctorHttpGet = (url) => {
    httpCalls.push(url);
    return inner(url);
  };

  const deps: DoctorDeps = {
    env: opts.env ?? {},
    fs,
    http,
    loadGrant: opts.loadGrant ?? (() => Promise.resolve({})),
    policyScopes:
      opts.policyScopes ?? (() => assert.fail('the policy set is read only with recorded scopes')),
    stdout: (line) => outLines.push(line),
    stderr: (line) => errLines.push(line),
    clock: fakeClock(opts.nowMs ?? 1_700_000_000_000),
    platform: opts.platform ?? 'linux',
    ...(opts.execArgv !== undefined ? { execArgv: opts.execArgv } : {}),
  };

  return { deps, outLines, errLines, httpCalls, stdout: () => outLines.join('\n') };
}

// --- Shared healthy fixture ---------------------------------------------------------------

const TOKEN_FILE = '/home/u/.config/x-mcp/tokens.json';
const TOKEN_DIR = '/home/u/.config/x-mcp';

const HEALTHY_ENV: Record<string, string> = {
  X_MCP_AUTH_MODE: 'oauth2',
  X_MCP_CLIENT_ID: 'client-id-123',
  X_MCP_TOKEN_FILE: TOKEN_FILE,
};

const HEALTHY_FILES: Record<string, FakeFile> = {
  [TOKEN_DIR]: { kind: 'directory', mode: 0o700 },
  [TOKEN_FILE]: { kind: 'file', mode: 0o600 },
};

// --- Healthy path -------------------------------------------------------------------------

test('healthy env exits 0 and prints the resolved auth mode + two-axis policy matrix (T-205)', async () => {
  const f = makeDeps({ env: HEALTHY_ENV, files: HEALTHY_FILES });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const output = f.stdout();
  assert.match(output, /auth mode: oauth2/);
  assert.match(output, /policy preset: read-only/);
  // The matrix is core/policy's resolution — read-only grants read:* except read:dm.
  assert.match(output, /allowed cells — tools in these cells register and run: .*read:content/);
  assert.match(output, /allowed cells .*read:account/);
  assert.match(output, /denied cells .*read:dm/);
  assert.match(output, /denied cells .*write:content/);
  assert.match(output, /denied cells — tools in these cells are registered but annotated/);
  // Q84 — the packages line: the standard set is always on, no opt-in package is.
  assert.match(output, /packages: the 12 standard packages; opt-in packages on: \(none\)/);
  assert.match(output, /doctor: healthy/);
});

test('policy overrides resolve through core/policy — deny wins over allow (POL-2)', async () => {
  const f = makeDeps({
    env: {
      ...HEALTHY_ENV,
      X_MCP_POLICY: 'full',
      X_MCP_POLICY_ALLOW: 'write:dm',
      X_MCP_POLICY_DENY: 'write:dm,destructive:content',
    },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const output = f.stdout();
  const allowedLine = f.outLines.find((l) => l.startsWith('allowed cells'));
  const deniedLine = f.outLines.find((l) => l.startsWith('denied cells'));
  assert.ok(allowedLine !== undefined && deniedLine !== undefined);
  assert.match(deniedLine, /write:dm/); // allow + deny → denied (deny wins)
  assert.match(deniedLine, /destructive:content/); // preset grant revoked by deny
  assert.match(allowedLine, /write:content/); // rest of `full` stays allowed
  assert.match(output, /registered but annotated as disabled/); // hideDenied off → annotate, not hide
});

test('X_MCP_HIDE_DENIED=1 prints that denied tools are hidden from registration (POL-7)', async () => {
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_HIDE_DENIED: '1' },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /hidden from registration \(X_MCP_HIDE_DENIED=1\)/);
});

// --- Broken env: remediation text + masking (CFG-5) ---------------------------------------

test('broken env exits 1 with the taxonomy remediation text (CFG-5)', async () => {
  const f = makeDeps({ env: { X_MCP_AUTH_MODE: 'app-only' } });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  const output = f.stdout();
  // parseConfig's validation XError message is surfaced verbatim — that IS the remediation.
  assert.match(output, /X_MCP_AUTH_MODE=app-only requires X_MCP_BEARER_TOKEN/);
  assert.match(output, /\[fail\]\s+config:/);
  assert.match(output, /remaining checks skipped/);
  assert.match(output, /doctor: 1 problem found/);
});

test('secret values never appear in output on a failing config (T-205 masking)', async () => {
  const secret = 'super-secret-bearer-value-9f3a';
  const f = makeDeps({
    env: { X_MCP_AUTH_MODE: 'oauth2', X_MCP_BEARER_TOKEN: secret, X_MCP_TOKEN_FILE: TOKEN_FILE },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.ok(!f.stdout().includes(secret), 'stdout leaked a secret value');
  assert.ok(!f.errLines.join('\n').includes(secret), 'stderr leaked a secret value');
});

test('credentials are reported as presence only — client secret masked, never printed', async () => {
  const secret = 'confidential-client-secret-77';
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_CLIENT_SECRET: secret },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const output = f.stdout();
  assert.match(output, /client secret set \(masked\)/);
  assert.ok(!output.includes(secret), 'stdout leaked the client secret');
});

test('config warnings (CFG-8 unknown X_MCP_* var) surface as warnings, not failures', async () => {
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_POLCY: 'full' },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /\[warn\]\s+config: Unknown environment variable X_MCP_POLCY/);
  assert.match(f.stdout(), /doctor: healthy/);
});

// --- Paths & permissions (SEC-T13, T1, AUTH-5, PLAT-2) ------------------------------------

test('perms: group/other-writable token directory is a failing check (SEC-T13)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: { ...HEALTHY_FILES, [TOKEN_DIR]: { kind: 'directory', mode: 0o770 } },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  const output = f.stdout();
  assert.match(output, /\[fail\]\s+token directory: .*writable by group\/other \(mode 0770\)/);
  assert.match(output, /chmod 700/);
});

test('perms: token file mode wider than 0600 is reported as a warning (T1)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: { ...HEALTHY_FILES, [TOKEN_FILE]: { kind: 'file', mode: 0o644 } },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0); // warn only — startup would keep running too
  const output = f.stdout();
  assert.match(output, /\[warn\]\s+token file: .*group\/other \(mode 0644\)/);
  assert.match(output, /chmod 600/);
});

test('token file that is not a regular file (symlink) is a failing check (SEC-T13)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: { ...HEALTHY_FILES, [TOKEN_FILE]: { kind: 'other' } },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+token file: .*not a regular file/);
});

test('missing token file is only a warning pointing at authorize (pre-auth doctor run)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: { [TOKEN_DIR]: { kind: 'directory', mode: 0o700 } },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /\[warn\]\s+token file: .*not found — run `npx x-mcp-ai authorize`/);
});

test('lock leftovers: a stale <token-file>.lock is noted with its age (AUTH-5)', async () => {
  const now = 1_700_000_000_000;
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: {
      ...HEALTHY_FILES,
      [`${TOKEN_FILE}.lock`]: { kind: 'file', mode: 0o600, mtimeMs: now - 90_000 },
    },
    nowMs: now,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0); // noted, not failed — the server itself fails closed at runtime
  assert.match(
    f.stdout(),
    /\[warn\]\s+token lock: leftover lock file .*tokens\.json\.lock \(age 90 s\)/,
  );
  assert.match(f.stdout(), /AUTH-5/);
});

test('lock leftovers: a stale <token-file>.lock.reclaim mutex is noted on its own (AUTH-5)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: {
      ...HEALTHY_FILES,
      [`${TOKEN_FILE}.lock.reclaim`]: { kind: 'file', mode: 0o600 },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const lines = f.stdout().split('\n');
  const noted = lines.filter((line) => line.includes('leftover lock file'));
  assert.equal(noted.length, 1);
  assert.match(noted[0] ?? '', /tokens\.json\.lock\.reclaim — a crashed process/);
});

test('win32: POSIX permission checks degrade with an explicit note naming icacls (PLAT-2, AUTH-12)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: {
      // Wide-open modes must NOT fail on Windows — the bits are not meaningful there.
      [TOKEN_DIR]: { kind: 'directory', mode: 0o777 },
      [TOKEN_FILE]: { kind: 'file', mode: 0o777 },
    },
    platform: 'win32',
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const output = f.stdout();
  assert.match(output, /\[note\]\s+permissions: PLAT-2/);
  // AUTH-12 — the note names the operator's responsibility and the literal ACL command.
  assert.ok(output.includes("operator's responsibility"));
  assert.ok(output.includes(`icacls "${TOKEN_FILE}"`));
  assert.doesNotMatch(output, /\[fail\]/);
});

test('media dir: X_MCP_MEDIA_DIR pointing at a missing directory is a failing check', async () => {
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_MEDIA_DIR: '/home/u/media' },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+media dir: X_MCP_MEDIA_DIR \/home\/u\/media does not exist/);
});

// --- CFG-9 — synced-storage warning --------------------------------------------------------

test('CFG-9: token file under Dropbox produces a synced-storage warning, not a failure', async () => {
  const tokenFile = '/home/u/Dropbox/x-mcp/tokens.json';
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_TOKEN_FILE: tokenFile },
    files: {
      '/home/u/Dropbox/x-mcp': { kind: 'directory', mode: 0o700 },
      [tokenFile]: { kind: 'file', mode: 0o600 },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /\[warn\]\s+token file: CFG-9: .*Dropbox.*keep this file on local disk/);
});

test('CFG-9: iCloud Drive (Mobile Documents) and macOS CloudStorage paths are detected', async () => {
  const icloud = '/Users/u/Library/Mobile Documents/x-mcp/tokens.json';
  const f1 = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_TOKEN_FILE: icloud },
    files: {
      '/Users/u/Library/Mobile Documents/x-mcp': { kind: 'directory', mode: 0o700 },
      [icloud]: { kind: 'file', mode: 0o600 },
    },
    platform: 'darwin',
  });
  assert.equal(await createDoctorCli(f1.deps)([]), 0);
  assert.match(f1.stdout(), /CFG-9: .*iCloud Drive/);

  const cloudStorage = '/Users/u/Library/CloudStorage/GoogleDrive-u@example.com/x-mcp/tokens.json';
  const f2 = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_TOKEN_FILE: cloudStorage },
    files: { [cloudStorage]: { kind: 'file', mode: 0o600 } },
    platform: 'darwin',
  });
  assert.equal(await createDoctorCli(f2.deps)([]), 0);
  assert.match(f2.stdout(), /CFG-9: .*Google Drive/);
});

test('CFG-9: OneDrive on a Windows-style path is detected (segments split on backslash)', async () => {
  const tokenFile = 'C:\\Users\\u\\OneDrive\\x-mcp\\tokens.json';
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_TOKEN_FILE: tokenFile },
    files: {
      'C:\\Users\\u\\OneDrive\\x-mcp': { kind: 'directory' },
      [tokenFile]: { kind: 'file' },
    },
    platform: 'win32',
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /CFG-9: .*OneDrive/);
});

// --- Profiles file (CFG-3/6) ----------------------------------------------------------------

const PROFILES_ENV: Record<string, string> = {
  X_MCP_TOKEN_FILE: TOKEN_FILE,
  X_MCP_PROFILES_FILE: '/home/u/profiles.json',
  X_MCP_PROFILE: 'work',
};

test('profiles file: unreadable file is a failing check with the read error surfaced', async () => {
  const f = makeDeps({ env: PROFILES_ENV, files: HEALTHY_FILES });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+profiles file: cannot read \/home\/u\/profiles\.json/);
});

test('profiles content is re-validated through parseConfig — invalid profile policy fails (CFG-6)', async () => {
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': {
        kind: 'file',
        mode: 0o600,
        content: '{"work":{"policy":"read-olny"}}',
      },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+config: .*invalid policy.*read-olny/);
});

// Both masking tests below need a doctor line that actually CONTAINS the secret, otherwise
// they would pass with the redactor removed. The only message that echoes profile input
// verbatim is the invalid-policy failure, so the profile's `policy` is set to the very
// string stored as a credential — contrived on purpose, and the sole observable proof that
// the value was learned from the profiles file rather than from the environment.

test('a profile-sourced secret is masked too, not just an env-sourced one (T-205/CFG-3)', async () => {
  const secret = 'profile-only-bearer-token-4b21';
  const f = makeDeps({
    env: { X_MCP_PROFILES_FILE: '/home/u/profiles.json', X_MCP_PROFILE: 'work' },
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': {
        kind: 'file',
        mode: 0o600,
        content: JSON.stringify({
          work: { auth_mode: 'app-only', bearer_token: secret, policy: secret },
        }),
      },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+config: .*invalid policy.*\[redacted\]/);
  assert.ok(!f.stdout().includes(secret), 'stdout leaked a profile-sourced secret');
  assert.ok(!f.errLines.join('\n').includes(secret), 'stderr leaked a profile-sourced secret');
});

test('secrets of the NON-selected profiles are masked as well (T-205)', async () => {
  const other = 'other-profile-client-secret-8c05';
  const f = makeDeps({
    env: { X_MCP_PROFILES_FILE: '/home/u/profiles.json', X_MCP_PROFILE: 'work' },
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': {
        kind: 'file',
        mode: 0o600,
        // The credential lives in `spare`, which is never selected and never validated in
        // depth; only `work` reaches the message that prints it.
        content: JSON.stringify({
          work: { auth_mode: 'app-only', bearer_token: 'work-token', policy: other },
          spare: { auth_mode: 'oauth2', client_secret: other, token_file: TOKEN_FILE },
        }),
      },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+config: .*invalid policy.*\[redacted\]/);
  assert.ok(!f.stdout().includes(other), 'stdout leaked an unrelated profile secret');
});

test('profiles file readable by group/other warns like the token file (CFG-6)', async () => {
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': { kind: 'file', mode: 0o644, content: '{"work":{}}' },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /\[warn\]\s+profiles file: .*group\/other \(mode 0644\).*CFG-6/);
});

// --- Connectivity (opt-in, injected http) ---------------------------------------------------

test('connectivity is off by default — the injected http callable is never invoked', async () => {
  const f = makeDeps({ env: HEALTHY_ENV, files: HEALTHY_FILES });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.equal(f.httpCalls.length, 0);
  assert.match(f.stdout(), /\[note\]\s+connectivity: skipped — pass --connect/);
});

test('--connect performs exactly one GET through the injected http callable', async () => {
  const f = makeDeps({ env: HEALTHY_ENV, files: HEALTHY_FILES });
  const code = await createDoctorCli(f.deps)(['--connect']);
  assert.equal(code, 0);
  assert.deepEqual(f.httpCalls, ['https://api.x.com/2/openapi.json']);
  assert.match(
    f.stdout(),
    /\[ok\]\s+connectivity: GET https:\/\/api\.x\.com\/2\/openapi\.json → HTTP 200/,
  );
});

test('DRIFT-8: --connect prints the API version X served; newer or missing never fails the run', async () => {
  const run = async (apiVersion?: string | null): Promise<string> => {
    const f = makeDeps({
      env: HEALTHY_ENV,
      files: HEALTHY_FILES,
      http: () =>
        Promise.resolve({ status: 200, ...(apiVersion !== undefined ? { apiVersion } : {}) }),
    });
    assert.equal(await createDoctorCli(f.deps)(['--connect']), 0);
    return f.stdout();
  };
  assert.match(await run('2.175'), /\[ok\]\s+api version: 2\.175 \(/);
  assert.match(await run('2.176'), /\[warn\]\s+api version: X served API version 2\.176, newer/);
  for (const absent of [undefined, null]) {
    assert.match(await run(absent), /\[note\]\s+api version: the response named no valid/);
  }
  const hostile = await run('\u001b[2Jfake terminal text');
  assert.match(hostile, /\[note\]\s+api version: the response named no valid/);
  assert.ok(!hostile.includes('fake terminal text'));
});

test('--connect network failure exits 1 with a network-flavored remediation', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: HEALTHY_FILES,
    http: () => Promise.reject(new Error('getaddrinfo ENOTFOUND api.x.com')),
  });
  const code = await createDoctorCli(f.deps)(['--connect']);
  assert.equal(code, 1);
  const output = f.stdout();
  assert.match(output, /\[fail\]\s+connectivity: GET .* failed — getaddrinfo ENOTFOUND/);
  assert.match(output, /check DNS\/TLS/);
});

// --- Proxy (CFG-7/AUTH-14) -----------------------------------------------------------------

test('CFG-7/AUTH-14: env proxying without the opt-in is a [warn] config line, not a failure', async () => {
  const f = makeDeps({
    env: { ...HEALTHY_ENV, HTTPS_PROXY: 'http://proxy.corp:3128' },
    files: HEALTHY_FILES,
    execArgv: ['--use-env-proxy'],
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /\[warn\]\s+config: Node env proxying is enabled .*HTTPS_PROXY is set/);
  assert.doesNotMatch(f.stdout(), /\[note\]\s+proxy:/);
});

test('CFG-7/AUTH-14: an opted-in proxy is a [note] line, and --connect failures point at it', async () => {
  const f = makeDeps({
    env: {
      ...HEALTHY_ENV,
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: 'http://proxy.corp:3128',
      X_MCP_ALLOW_PROXY: '1',
    },
    files: HEALTHY_FILES,
    http: () => Promise.reject(new Error('connect ECONNREFUSED')),
  });
  const code = await createDoctorCli(f.deps)(['--connect']);
  assert.equal(code, 1);
  const output = f.stdout();
  assert.match(output, /\[note\]\s+proxy: Node env proxying is enabled and HTTPS_PROXY is set/);
  assert.doesNotMatch(output, /\[warn\]\s+config: Node env proxying/);
  assert.match(output, /requests go through HTTPS_PROXY — check that proxy too/);
  assert.doesNotMatch(output, /ignores proxy environment variables/);
});

test('AUTH-14: a proxy exempted by NO_PROXY for both credential hosts is a [note] line, not a [warn]', async () => {
  const f = makeDeps({
    env: {
      ...HEALTHY_ENV,
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: 'http://proxy.corp:3128',
      NO_PROXY: 'api.x.com,upload.x.com',
    },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const output = f.stdout();
  assert.doesNotMatch(output, /\[warn\]\s+config: Node env proxying/);
  assert.match(output, /\[note\]\s+proxy: Node env proxying is enabled and HTTPS_PROXY is set/);
  assert.match(output, /NO_PROXY\/no_proxy already exempts api\.x\.com and upload\.x\.com/);
});

// --- Argument handling ----------------------------------------------------------------------

test('unknown argument exits 1 with usage on stderr and no checks run', async () => {
  const f = makeDeps({ env: HEALTHY_ENV, files: HEALTHY_FILES });
  const code = await createDoctorCli(f.deps)(['--bogus']);
  assert.equal(code, 1);
  assert.match(f.errLines.join('\n'), /unknown argument "--bogus"/);
  assert.match(f.errLines.join('\n'), /usage: x-mcp-ai doctor \[--connect\]/);
  assert.equal(f.outLines.length, 0);
});

// --- Keychain store, path-kind failures, and the plural summary -----------------------------

test('keychain backend: file checks are skipped and the store is reported as OS keychain', async () => {
  // X_MCP_TOKEN_KEYCHAIN=1 without an explicit token file resolves NO file path (CFG-2),
  // so no token dir/file/lock checks run at all — one [ok] line replaces the battery.
  const f = makeDeps({
    env: {
      X_MCP_AUTH_MODE: 'oauth2',
      X_MCP_CLIENT_ID: 'client-id-123',
      X_MCP_TOKEN_KEYCHAIN: '1',
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const output = f.stdout();
  assert.match(output, /\[ok\]\s+token store: OS keychain backend \(X_MCP_TOKEN_KEYCHAIN=1\)/);
  assert.match(output, /credentials: OAuth 2\.0 — .*token store OS keychain/);
  assert.doesNotMatch(output, /token directory/);
  assert.doesNotMatch(output, /token file/);
});

test('token directory that is not a directory is a failing check', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: { ...HEALTHY_FILES, [TOKEN_DIR]: { kind: 'file', mode: 0o600 } },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(
    f.stdout(),
    /\[fail\]\s+token directory: \/home\/u\/\.config\/x-mcp is not a directory/,
  );
});

test('lock leftovers: a lock without a readable mtime is noted without an age (AUTH-5)', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: {
      ...HEALTHY_FILES,
      [`${TOKEN_FILE}.lock`]: { kind: 'file', mode: 0o600 }, // no mtimeMs from the fake stat
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  const lockLine = f.outLines.find((l) => l.includes('token lock'));
  assert.ok(lockLine !== undefined);
  assert.match(lockLine, /leftover lock file .*tokens\.json\.lock — a crashed process/);
  assert.doesNotMatch(lockLine, /\(age /);
});

test('media dir: a non-directory fails, an existing directory is an [ok] line', async () => {
  const env = { ...HEALTHY_ENV, X_MCP_MEDIA_DIR: '/home/u/media' };

  const bad = makeDeps({
    env,
    files: { ...HEALTHY_FILES, '/home/u/media': { kind: 'file', mode: 0o600 } },
  });
  assert.equal(await createDoctorCli(bad.deps)([]), 1);
  assert.match(bad.stdout(), /\[fail\]\s+media dir: \/home\/u\/media is not a directory/);

  const good = makeDeps({
    env,
    files: { ...HEALTHY_FILES, '/home/u/media': { kind: 'directory', mode: 0o700 } },
  });
  assert.equal(await createDoctorCli(good.deps)([]), 0);
  assert.match(good.stdout(), /\[ok\]\s+media dir: \/home\/u\/media/);
});

test('two failing checks are counted with the plural summary line', async () => {
  // A writable token dir (SEC-T13) plus a missing media dir → exactly two failures.
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_MEDIA_DIR: '/home/u/media' },
    files: { ...HEALTHY_FILES, [TOKEN_DIR]: { kind: 'directory', mode: 0o770 } },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /doctor: 2 problems found/);
});

// --- Profiles file: path-kind arms and malformed documents ----------------------------------

test('profiles file with invalid JSON is a failing check naming the parse error', async () => {
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': { kind: 'file', mode: 0o600, content: '{ not json' },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(
    f.stdout(),
    /\[fail\]\s+profiles file: \/home\/u\/profiles\.json is not valid JSON — /,
  );
  assert.match(f.stdout(), /remaining checks skipped/);
});

test('a non-Error read rejection is JSON-rendered, never a raw [object] dump', async () => {
  // The fake fs only rejects with Errors, so the string-rejection arm of messageOf needs a
  // divergent fs spread over the assembled deps.
  const f = makeDeps({ env: PROFILES_ENV, files: HEALTHY_FILES });
  const fs: DoctorFs = {
    ...f.deps.fs,
    readFile: (p) =>
      p === '/home/u/profiles.json'
        ? // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the non-Error arm is the point
          Promise.reject('raw read failure')
        : f.deps.fs.readFile(p),
  };
  const code = await createDoctorCli({ ...f.deps, fs })([]);
  assert.equal(code, 1);
  assert.match(
    f.stdout(),
    /\[fail\]\s+profiles file: cannot read \/home\/u\/profiles\.json — "raw read failure"/,
  );
});

test('profiles file readable but not stat-able is reported as not found', async () => {
  // stat and readFile diverge in real life (e.g. a parent-dir search-permission quirk):
  // the config load succeeds from the content while the path check finds nothing.
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': { kind: 'file', mode: 0o600, content: '{"work":{}}' },
    },
  });
  const fs: DoctorFs = {
    ...f.deps.fs,
    stat: (p) => (p === '/home/u/profiles.json' ? Promise.resolve(null) : f.deps.fs.stat(p)),
  };
  const code = await createDoctorCli({ ...f.deps, fs })([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+profiles file: \/home\/u\/profiles\.json not found/);
});

test('profiles path that is not a regular file is a failing check', async () => {
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': { kind: 'directory', mode: 0o600, content: '{"work":{}}' },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(
    f.stdout(),
    /\[fail\]\s+profiles file: \/home\/u\/profiles\.json is not a regular file/,
  );
});

test('healthy profiles file at mode 0600 gets an [ok] line with the mode suffix', async () => {
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': { kind: 'file', mode: 0o600, content: '{"work":{}}' },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /\[ok\]\s+profiles file: \/home\/u\/profiles\.json \(mode 0600\)/);
});

test('a profiles document that is a JSON array fails validation without crashing the harvest', async () => {
  // harvestProfileSecrets must survive a malformed document (its early-return arm) — the
  // validation failure itself is parseConfig's CFG-6 job.
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': { kind: 'file', mode: 0o600, content: '["work"]' },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+config: invalid profiles file/);
});

test('non-object profile entries are skipped by the secret harvest, then fail validation', async () => {
  const f = makeDeps({
    env: PROFILES_ENV,
    files: {
      ...HEALTHY_FILES,
      '/home/u/profiles.json': {
        kind: 'file',
        mode: 0o600,
        content: JSON.stringify({
          work: { auth_mode: 'app-only', bearer_token: 'tok-w' },
          note: 'just a string',
          gone: null,
        }),
      },
    },
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 1);
  assert.match(f.stdout(), /\[fail\]\s+config: invalid profiles file/);
});

// --- Policy matrix edges: empty allowed / empty denied --------------------------------------

test('denying every cell prints "(none)" for the allowed cells', async () => {
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_POLICY_DENY: POLICY_CELLS.join(',') },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(f.stdout(), /allowed cells — tools in these cells register and run: \(none\)/);
});

test('full preset plus an explicit DM allow prints "(none)" for the denied cells', async () => {
  // `full` still excludes the DM cells (POL-3/4) — only an explicit ALLOW closes the gap.
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_POLICY: 'full', X_MCP_POLICY_ALLOW: 'read:dm,write:dm' },
    files: HEALTHY_FILES,
  });
  const code = await createDoctorCli(f.deps)([]);
  assert.equal(code, 0);
  assert.match(
    f.stdout(),
    /denied cells — tools in these cells are registered but annotated as disabled: \(none\)/,
  );
});

// --- Account pin (Q61) --------------------------------------------------------------------

const PINNED_ENV = { ...HEALTHY_ENV, X_MCP_EXPECT_USER: '@Expected_One' };

test('PIN-7: doctor shows the expected and the recorded account when they match', async () => {
  const f = makeDeps({
    env: PINNED_ENV,
    files: HEALTHY_FILES,
    loadGrant: () => Promise.resolve({ account: { id: '1001', username: 'expected_one' } }),
  });
  assert.equal(await createDoctorCli(f.deps)([]), 0);
  assert.match(f.stdout(), /expected account: @Expected_One \(X_MCP_EXPECT_USER\)/);
  assert.match(f.stdout(), /\[ok\] +recorded account: @expected_one \(id 1001\)/);
  assert.equal(f.httpCalls.length, 0);
});

test('PIN-7: another account and an unrecorded one fail; a missing token only warns', async () => {
  const cases = [
    {
      stored: { account: { id: '2002', username: 'other_one' } },
      code: 1,
      line: /\[fail\] recorded account: .*belongs to @other_one \(id 2002\)/,
    },
    { stored: {}, code: 1, line: /\[fail\] recorded account: .*no account recorded/ },
    { stored: null, code: 0, line: /\[warn\] recorded account: .*no token is stored/ },
  ];
  for (const c of cases) {
    const f = makeDeps({
      env: PINNED_ENV,
      files: HEALTHY_FILES,
      loadGrant: () => Promise.resolve(c.stored),
    });
    assert.equal(await createDoctorCli(f.deps)([]), c.code);
    assert.match(f.stdout(), c.line);
  }
});

test('PIN-7: an unreadable token store is a failing check, not a crash', async () => {
  const f = makeDeps({
    env: PINNED_ENV,
    files: HEALTHY_FILES,
    loadGrant: () => Promise.reject(new Error('store is locked')),
  });
  assert.equal(await createDoctorCli(f.deps)([]), 1);
  assert.match(f.stdout(), /recorded account: the token store could not be read — store is locked/);
  assert.equal(f.stdout().split('store is locked').length, 2, 'reported once');
});

test('PIN-5: without the setting doctor prints no account, not even a recorded one', async () => {
  const f = makeDeps({
    env: HEALTHY_ENV,
    files: HEALTHY_FILES,
    loadGrant: () => Promise.resolve({ account: { id: '1001', username: 'expected_one' } }),
  });
  assert.equal(await createDoctorCli(f.deps)([]), 0);
  assert.doesNotMatch(f.stdout(), /expected account|recorded account|expected_one/);
});

// --- Granted scopes (Q62) -----------------------------------------------------------------

/** The `granted scopes` lines of one healthy run; the exit code must stay 0. */
async function grantedScopeLines(opts: FakeDepsOptions): Promise<string[]> {
  const f = makeDeps({ env: HEALTHY_ENV, files: HEALTHY_FILES, ...opts });
  assert.equal(await createDoctorCli(f.deps)([]), 0);
  assert.equal(f.httpCalls.length, 0);
  return f.outLines.filter((line) => line.includes('granted scopes: '));
}

test('AUTH-25: doctor lists granted scopes the policy never uses, and used ones not granted', async () => {
  const policyScopes: DoctorDeps['policyScopes'] = () => ['tweet.read', 'users.read', 'list.read'];
  const run = (scopes: readonly string[]): Promise<string[]> =>
    grantedScopeLines({ policyScopes, loadGrant: () => Promise.resolve({ scopes }) });

  const wide = await run(['tweet.read', 'users.read', 'list.read', 'dm.write', 'new.scope']);
  assert.equal(wide.length, 1);
  assert.match(
    wide[0] ?? '',
    /^\[note\] granted scopes: no tool allowed by this policy uses dm\.write, new\.scope — .*authorize --scopes policy/,
  );

  const narrow = await run(['tweet.read', 'users.read']);
  assert.equal(narrow.length, 1);
  assert.match(
    narrow[0] ?? '',
    /^\[note\] granted scopes: the sign-in lacks list\.read, .*authorize/,
  );

  assert.equal((await run(['tweet.read', 'dm.write'])).length, 2);

  const exact = await run(['list.read', 'tweet.read', 'users.read']);
  assert.equal(exact.length, 1);
  assert.match(exact[0] ?? '', /^\[ok\] +granted scopes: exactly those this policy uses/);
});

test('AUTH-25: nothing recorded is said as such, with what records it', async () => {
  const closed: DoctorDeps['loadGrant'] = () => assert.fail('the token store must stay closed');
  const cases: [FakeDepsOptions, RegExp][] = [
    [{}, /not recorded beside this token .*authorize` records them/],
    [{ loadGrant: () => Promise.resolve(null) }, /no token is stored/],
    // Opening the file store creates its directory, so a missing file is not opened.
    [{ files: {}, loadGrant: closed }, /no token is stored/],
    [
      {
        env: { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'bearer-secret' },
        loadGrant: closed,
      },
      /the bearer token comes from the environment.*authorize` records them/,
    ],
  ];
  for (const [opts, expected] of cases) {
    const lines = await grantedScopeLines(opts);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /^\[note\] granted scopes: not recorded/);
    assert.match(lines[0] ?? '', expected);
  }
});

test('AUTH-25: the keychain is asked although there is no token file', async () => {
  const lines = await grantedScopeLines({
    env: { X_MCP_CLIENT_ID: 'client-id', X_MCP_TOKEN_KEYCHAIN: '1' },
    files: {},
    loadGrant: () => Promise.resolve({ scopes: ['tweet.read'] }),
    policyScopes: () => ['tweet.read'],
  });
  assert.match(lines[0] ?? '', /exactly those this policy uses/);
});

test('AUTH-25: without the pin an unreadable store only warns', async () => {
  const lines = await grantedScopeLines({
    loadGrant: () => Promise.reject(new Error('store is locked')),
  });
  assert.deepEqual(lines, [
    '[warn] granted scopes: the token store could not be read — store is locked',
  ]);
});

test('DEMO-8: demo mode is reported, no token is read and --connect sends nothing', async () => {
  const f = makeDeps({
    env: { ...HEALTHY_ENV, X_MCP_DEMO: '1' },
    loadGrant: () => assert.fail('doctor read the token store in demo mode'),
  });
  assert.equal(await createDoctorCli(f.deps)(['--connect']), 0);
  assert.match(f.stdout(), /DEMO MODE \(X_MCP_DEMO=1\)/);
  assert.match(f.stdout(), /none — demo mode reads no token/);
  assert.match(f.stdout(), /skipped — demo mode sends nothing to X/);
  assert.deepEqual(f.httpCalls, []);
});
