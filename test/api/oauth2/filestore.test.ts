// Tests for the file-backed TokenStore (T-202 / WP-2.1) — docs/02 §4A, docs/04
// §4.1-4.2, docs/07 AUTH-5/AUTH-7/AUTH-9/PLAT-1/PLAT-2, threat SEC-T13/T1.
//
// The suites run against the REAL filesystem inside a fresh mkdtemp directory per
// test; time and waiting are fully faked (fakeSleep advances fakeClock — no test ever
// waits for real), and the TokenFs seam injects the faults that cannot be produced
// safely on a healthy machine (EEXIST races, win32 rename failures, kill-9 leftovers).

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  constants as FSC,
  mkdtempSync,
  promises as fsp,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { fakeClock, fakeSleep } from '../../helpers/index.js';
import { XError } from '../../../src/core/errors.js';
import {
  createFileTokenStore,
  nodeTokenFs,
  parseTokenScopes,
  LOCK_POLL_MS,
  LOCK_STALE_MS,
  LOCK_WAIT_MS,
  tokenFilePermissionWarning,
  tokenFileStartupWarnings,
  WIN32_RENAME_ATTEMPTS,
  WIN32_RENAME_DELAY_MS,
} from '../../../src/api/oauth2/filestore.js';
import type { FileTokenStoreOptions, TokenFs } from '../../../src/api/oauth2/filestore.js';
import { createRefreshMachine } from '../../../src/api/oauth2/machine.js';
import type { TokenPair } from '../../../src/core/ports.js';

/**
 * Windows has no POSIX permission bits at all: `stat()` reports a synthetic 0666 for every
 * entry and `chmod` only toggles the read-only attribute. This suite pins `platform: 'linux'`
 * on purpose — the POSIX branches are the ones worth exercising on every OS — so on win32 the
 * MODE dimension, and only that dimension, is simulated through the `TokenFs` seam: modes are
 * tracked from the `mode` argument the store itself passes to `open`/`mkdir`, `stat` reports
 * the tracked value, and `h.chmod` updates it. Everything else stays on the real filesystem
 * exactly as on POSIX — real files, real renames, real `O_EXCL` races, real directory reads.
 *
 * Without this the pinned POSIX branch would inspect a directory that always looks
 * group/other-writable, and every test in the file would fail on the one platform whose
 * filesystem semantics it is not trying to test.
 */
const SIMULATED_MODES = process.platform === 'win32';

/** Mode assumed for a path the suite created directly; every such write uses 0600. */
const DEFAULT_SIMULATED_MODE = 0o600;

/** `nodeTokenFs` with the mode dimension tracked in `modes` (win32 only — see above). */
function modeTrackingFs(modes: Map<string, number>): TokenFs {
  return {
    async open(path, flags, mode) {
      const handle = await nodeTokenFs.open(path, flags, mode);
      if (mode !== undefined && (flags & FSC.O_CREAT) !== 0) modes.set(path, mode);
      return {
        readFile: (options) => handle.readFile(options),
        writeFile: (data, options) => handle.writeFile(data, options),
        stat: () => Promise.resolve({ mode: modes.get(path) ?? DEFAULT_SIMULATED_MODE }),
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
    async rename(oldPath, newPath) {
      await nodeTokenFs.rename(oldPath, newPath);
      const mode = modes.get(oldPath);
      modes.delete(oldPath);
      modes.set(newPath, mode ?? DEFAULT_SIMULATED_MODE);
    },
    async unlink(path) {
      await nodeTokenFs.unlink(path);
      modes.delete(path);
    },
    async stat(path) {
      await nodeTokenFs.stat(path); // a genuinely missing path must still throw ENOENT
      return { mode: modes.get(path) ?? DEFAULT_SIMULATED_MODE };
    },
    async mkdir(path, options) {
      const result = await nodeTokenFs.mkdir(path, options);
      if (!modes.has(path)) modes.set(path, options.mode);
      return result;
    },
  };
}

/**
 * `fs.constants.O_NOFOLLOW` does not exist on win32 — Node defines it only where the kernel
 * does. The axes that assert refusal-BY-`O_NOFOLLOW` are asserting a kernel guarantee that
 * platform does not have, so they skip there rather than assert a fiction. The win32
 * degradation itself is not lost: the PLAT-2 axes cover it by injecting `platform: 'win32'`.
 */
const noFollowSkip = process.platform === 'win32' ? 'win32 has no O_NOFOLLOW' : false;

/**
 * Symlink creation needs a privilege on Windows that CI accounts may not have; probe once so
 * the symlink axes skip with a reason instead of failing for the wrong cause.
 */
const symlinkSkip = ((): string | false => {
  const dir = mkdtempSync(join(os.tmpdir(), 'x-mcp-filestore-symlink-probe-'));
  const target = join(dir, 'target');
  const link = join(dir, 'link');
  try {
    writeFileSync(target, 'x');
    symlinkSync(target, link);
    return false;
  } catch {
    return 'this platform/account cannot create symlinks';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

interface Harness {
  readonly dir: string;
  readonly path: string;
  readonly lockPath: string;
  readonly clock: ReturnType<typeof fakeClock>;
  readonly sleep: ReturnType<typeof fakeSleep>;
  readonly warnings: string[];
  /** The `TokenFs` the harness's own stores use — wrap THIS, not `nodeTokenFs`, to inject faults. */
  readonly fs: TokenFs;
  /** Permission bits of a path as the store sees them (real on POSIX, tracked on win32). */
  mode(path: string): Promise<number>;
  /** Change those bits (a real `chmod` on POSIX, a tracked one on win32). */
  chmod(path: string, mode: number): Promise<void>;
  store(overrides?: Partial<FileTokenStoreOptions>): ReturnType<typeof createFileTokenStore>;
}

async function makeHarness(t: TestContext): Promise<Harness> {
  const dir = await fsp.mkdtemp(join(os.tmpdir(), 'x-mcp-filestore-'));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'tokens.json');
  const clock = fakeClock(1_000_000);
  const sleep = fakeSleep(clock);
  const warnings: string[] = [];
  // mkdtemp already made the directory 0700; seed it so the store's first stat agrees.
  const modes = new Map<string, number>([[dir, 0o700]]);
  const fs = SIMULATED_MODES ? modeTrackingFs(modes) : nodeTokenFs;
  return {
    dir,
    path,
    lockPath: `${path}.lock`,
    clock,
    sleep,
    warnings,
    fs,
    async mode(target) {
      if (SIMULATED_MODES) return modes.get(target) ?? DEFAULT_SIMULATED_MODE;
      return (await fsp.stat(target)).mode & 0o777;
    },
    async chmod(target, mode) {
      if (SIMULATED_MODES) {
        modes.set(target, mode);
        return;
      }
      await fsp.chmod(target, mode);
    },
    store(overrides) {
      return createFileTokenStore({
        path,
        clock,
        sleep: sleep.fn,
        platform: 'linux',
        fs,
        warn: (message) => warnings.push(message),
        ...overrides,
      });
    },
  };
}

const PAIR: TokenPair = {
  access_token: 'access-1',
  refresh_token: 'refresh-1',
  obtained_at: 1_000_000,
  expires_in: 7200,
};

async function assertAuthError(promise: Promise<unknown>, ...fragments: string[]): Promise<XError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(XError.is(caught), `expected an XError, got: ${String(caught)}`);
  assert.equal(caught.kind, 'auth');
  assert.equal(caught.retryable, false);
  for (const fragment of fragments) {
    assert.ok(
      caught.message.includes(fragment),
      `expected message to include "${fragment}", got: ${caught.message}`,
    );
  }
  return caught;
}

async function writeLockFile(lockPath: string, content: string): Promise<void> {
  await fsp.writeFile(lockPath, content, { encoding: 'utf8', mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Basic round-trip, permissions, corruption (T1, AUTH-9, SEC-T13)
// ---------------------------------------------------------------------------

test('T1: persist writes the token file with mode 0600 and load round-trips the pair', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  await store.persist(PAIR);
  assert.equal(await h.mode(h.path), 0o600);
  const loaded = await store.load();
  assert.ok(loaded !== null);
  assert.equal(loaded.access_token, PAIR.access_token);
  assert.equal(loaded.refresh_token, PAIR.refresh_token);
  assert.equal(loaded.obtained_at, PAIR.obtained_at);
  assert.equal(loaded.expires_in, PAIR.expires_in);
  assert.equal(loaded.version, 1); // first persist bumps the revision 0 → 1
  assert.deepEqual(h.warnings, []);
});

test('load returns null when the token file does not exist', async (t) => {
  const h = await makeHarness(t);
  assert.equal(await h.store().load(), null);
});

test('AUTH-9: empty token file fails closed with path and authorize hint, file untouched', async (t) => {
  const h = await makeHarness(t);
  await fsp.writeFile(h.path, '   \n', { mode: 0o600 });
  await assertAuthError(h.store().load(), h.path, 'left untouched', 'npx x-mcp-ai authorize');
  assert.equal(await fsp.readFile(h.path, 'utf8'), '   \n'); // never deleted or rewritten
});

test('AUTH-9: invalid JSON and missing required fields fail closed, file untouched', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();

  await fsp.writeFile(h.path, '{ not json', { mode: 0o600 });
  await assertAuthError(store.load(), h.path, 'not valid JSON', 'npx x-mcp-ai authorize');
  assert.equal(await fsp.readFile(h.path, 'utf8'), '{ not json');

  await fsp.writeFile(h.path, JSON.stringify({ version: 1, refresh_token: 'r' }), { mode: 0o600 });
  await assertAuthError(store.load(), h.path, 'access_token', 'npx x-mcp-ai authorize');

  await fsp.writeFile(h.path, JSON.stringify({ version: 1, access_token: 'a', expires_in: 7200 }), {
    mode: 0o600,
  });
  await assertAuthError(store.load(), h.path, 'obtained_at');

  await fsp.writeFile(h.path, JSON.stringify({ version: 1, access_token: 'a', obtained_at: 5 }), {
    mode: 0o600,
  });
  await assertAuthError(store.load(), h.path, 'expires_in');

  await fsp.writeFile(
    h.path,
    JSON.stringify({ version: 1, access_token: 'a', obtained_at: 5, expires_in: '7200' }),
    { mode: 0o600 },
  );
  await assertAuthError(store.load(), h.path, 'expires_in');
});

test('AUTH-11: an unknown lifetime persists as null and loads back as unknown, not corrupt', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();

  // The refresh machine marks a response without expires_in as NaN (unknown lifetime).
  await store.persist({ ...PAIR, expires_in: Number.NaN });
  const onDisk = JSON.parse(await fsp.readFile(h.path, 'utf8')) as Record<string, unknown>;
  assert.equal(onDisk['expires_in'], null);

  const loaded = await store.load();
  assert.ok(loaded !== null);
  assert.ok(Number.isNaN(loaded.expires_in), 'unknown stays unknown — no default is assumed');
  assert.equal(loaded.access_token, PAIR.access_token);
  assert.deepEqual(h.warnings, []);
});

test('T1: token file wider than 0600 warns once across repeated loads', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  await store.persist(PAIR);
  await h.chmod(h.path, 0o644);
  await store.load();
  await store.load();
  const permWarnings = h.warnings.filter((w) => w.includes('chmod 600'));
  assert.equal(permWarnings.length, 1);
  assert.ok(permWarnings[0]?.includes(h.path));
  assert.ok(permWarnings[0]?.includes('644'));
});

test('SEC-T13: group/other-writable token directory is refused by load and persist', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  await store.persist(PAIR);
  await h.chmod(h.dir, 0o770);
  await assertAuthError(store.load(), h.dir, 'chmod 700');
  await assertAuthError(store.persist(PAIR), h.dir, 'chmod 700');
  await h.chmod(h.dir, 0o777);
  await assertAuthError(store.load(), h.dir, 'chmod 700');
  await h.chmod(h.dir, 0o700); // restore for cleanup
});

// ---------------------------------------------------------------------------
// AUTH-12: the shared permission rule and the startup check
// ---------------------------------------------------------------------------

/** A fake `lstat` result for the startup-check seam. */
function fakeStat(mode: number, isFile = true): { mode: number; isFile(): boolean } {
  return { mode, isFile: () => isFile };
}

test('AUTH-12: tokenFilePermissionWarning is null at 0600/0400 and names path, mode, and fix above', () => {
  assert.equal(tokenFilePermissionWarning('/t/tokens.json', 0o100600), null);
  assert.equal(tokenFilePermissionWarning('/t/tokens.json', 0o100400), null);
  const warning = tokenFilePermissionWarning('/t/tokens.json', 0o100640);
  assert.ok(warning !== null);
  assert.ok(warning.includes('/t/tokens.json'));
  assert.ok(warning.includes('mode 640'));
  assert.ok(warning.includes('chmod 600 /t/tokens.json'));
  assert.ok(!warning.includes('\n'), 'the warning must be a single line');
});

test('AUTH-12: startup check warns once for a group/other-accessible token file on POSIX', () => {
  const warnings = tokenFileStartupWarnings('/t/tokens.json', {
    platform: 'linux',
    lstat: () => fakeStat(0o100604),
  });
  assert.deepEqual(warnings, [tokenFilePermissionWarning('/t/tokens.json', 0o100604)]);
});

test('AUTH-12: startup check is silent for 0600, missing, and non-regular on POSIX', () => {
  const missing = (): never => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  assert.deepEqual(
    tokenFileStartupWarnings('/t/tokens.json', {
      platform: 'linux',
      lstat: () => fakeStat(0o100600),
    }),
    [],
  );
  assert.deepEqual(
    tokenFileStartupWarnings('/t/tokens.json', { platform: 'linux', lstat: missing }),
    [],
  );
  assert.deepEqual(
    tokenFileStartupWarnings('/t/tokens.json', {
      platform: 'linux',
      lstat: () => fakeStat(0o120777, false), // a symlink — the store refuses it on use
    }),
    [],
  );
});

test('AUTH-12/PLAT-2: startup check on win32 warns once with the ACL-responsibility notice, without consulting POSIX mode bits', () => {
  let probed = false;
  const warnings = tokenFileStartupWarnings('/t/tokens.json', {
    platform: 'win32',
    lstat: () => {
      probed = true;
      return fakeStat(0o100777);
    },
  });
  assert.equal(probed, false, 'win32 must not consult POSIX mode bits at all');
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]?.includes('/t/tokens.json'));
  assert.ok(warnings[0]?.includes('not enforced'));
  assert.ok(warnings[0]?.includes("operator's responsibility"));
  assert.ok(warnings[0]?.includes('icacls "/t/tokens.json"'));
  assert.ok(warnings[0]?.includes('npx x-mcp-ai doctor'));
  assert.ok(!warnings[0]?.includes('\n'), 'the warning must be a single line');
});

test(
  'AUTH-12: startup check reads the real file mode through the default lstat',
  { skip: SIMULATED_MODES ? 'win32 has no POSIX mode bits' : false },
  async (t) => {
    const h = await makeHarness(t);
    await h.store().persist(PAIR);
    assert.deepEqual(tokenFileStartupWarnings(h.path), []);
    await h.chmod(h.path, 0o644);
    const warnings = tokenFileStartupWarnings(h.path);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]?.includes('mode 644'));
  },
);

test('AUTH-12: permissionWarningAlreadyReported suppresses the load()-time POSIX duplicate', async (t) => {
  // Reproduces the composition root's flow: the startup check (tokenFileStartupWarnings,
  // asserted above) already printed the too-wide finding, so the store it hands the
  // finding to via this option must not print the SAME finding again on first load().
  const h = await makeHarness(t);
  await h.store().persist(PAIR);
  await h.chmod(h.path, 0o644);
  const seededStore = h.store({ permissionWarningAlreadyReported: true });
  await seededStore.load();
  await seededStore.load();
  assert.equal(h.warnings.filter((w) => w.includes('chmod 600')).length, 0);
});

test('AUTH-12: permissionWarningAlreadyReported also suppresses the win32 ensureDir() duplicate', async (t) => {
  // AUTH-12b's new startup-time win32 warning and the store's pre-existing lazy win32
  // warning say the same thing (PLAT-2); seeding both dedup keys stops the fix from
  // creating a NEW win32-only duplicate (startup, then again on first load/persist).
  const h = await makeHarness(t);
  const store = h.store({ platform: 'win32', permissionWarningAlreadyReported: true });
  await store.persist(PAIR);
  await store.load();
  assert.equal(h.warnings.filter((w) => w.includes('POSIX permission checks')).length, 0);
});

// ---------------------------------------------------------------------------
// PLAT-2: explicit degradation on win32
// ---------------------------------------------------------------------------

test('PLAT-2/AUTH-12: POSIX permission checks are skipped on win32 with a one-time warning', async (t) => {
  const h = await makeHarness(t);
  const store = h.store({ platform: 'win32' });
  await store.persist(PAIR);
  await h.chmod(h.dir, 0o777); // would be refused on POSIX
  await h.chmod(h.path, 0o644); // would warn on POSIX
  assert.ok((await store.load()) !== null); // no refusal on win32
  await store.load();
  const permsWarnings = h.warnings.filter((w) => w.includes('POSIX permission checks'));
  assert.equal(permsWarnings.length, 1);
  // AUTH-12 — the wording hands the operator the responsibility and the exact commands.
  assert.ok(permsWarnings[0]?.includes('not enforced'));
  assert.ok(permsWarnings[0]?.includes("operator's responsibility"));
  assert.ok(permsWarnings[0]?.includes(`icacls "${h.path}"`));
  assert.ok(permsWarnings[0]?.includes('npx x-mcp-ai doctor'));
  assert.equal(
    h.warnings.filter((w) => w.includes('chmod 600')).length,
    0, // the file-perms warning must not fire on win32
  );
  await h.chmod(h.dir, 0o700);
});

test(
  'PLAT-2: O_NOFOLLOW is omitted from open flags on win32 with a one-time warning',
  {
    skip: noFollowSkip,
  },
  async (t) => {
    const h = await makeHarness(t);
    const openFlags: number[] = [];
    const recordingFs: TokenFs = {
      ...h.fs,
      open: (path, flags, mode) => {
        openFlags.push(flags);
        return h.fs.open(path, flags, mode);
      },
    };

    const posixStore = h.store({ fs: recordingFs });
    await posixStore.persist(PAIR);
    assert.ok(openFlags.every((f) => (f & FSC.O_NOFOLLOW) !== 0));

    openFlags.length = 0;
    const winStore = h.store({ platform: 'win32', fs: recordingFs });
    await winStore.persist(PAIR);
    await winStore.load();
    assert.ok(openFlags.length > 0);
    assert.ok(openFlags.every((f) => (f & FSC.O_NOFOLLOW) === 0));
    assert.equal(h.warnings.filter((w) => w.includes('O_NOFOLLOW')).length, 1);
  },
);

// ---------------------------------------------------------------------------
// SEC-T13: symlink refusal on the token path
// ---------------------------------------------------------------------------

test(
  'SEC-T13: a symlinked token file is refused on load and the target is never read',
  {
    skip: noFollowSkip,
  },
  async (t) => {
    const h = await makeHarness(t);
    const target = join(h.dir, 'victim.json');
    await fsp.writeFile(target, JSON.stringify({ version: 1, access_token: 'stolen' }), {
      mode: 0o600,
    });
    await fsp.symlink(target, h.path);
    await assertAuthError(h.store().load(), h.path, 'symbolic link', 'refusing');
  },
);

test(
  'SEC-T13: persist over a symlinked token path replaces the link and never writes through it',
  {
    skip: symlinkSkip,
  },
  async (t) => {
    const h = await makeHarness(t);
    const target = join(h.dir, 'victim.txt');
    await fsp.writeFile(target, 'victim-content', { mode: 0o600 });
    await fsp.symlink(target, h.path);
    const store = h.store();
    await store.persist(PAIR);
    // rename() replaced the symlink itself with the real tmp file...
    const stat = await fsp.lstat(h.path);
    assert.equal(stat.isSymbolicLink(), false);
    // ...and the symlink target was never written through.
    assert.equal(await fsp.readFile(target, 'utf8'), 'victim-content');
    const loaded = await store.load();
    assert.equal(loaded?.access_token, PAIR.access_token);
  },
);

test(
  'SEC-T13: a symlink planted at the first tmp candidate is skipped, its target untouched',
  {
    skip: symlinkSkip,
  },
  async (t) => {
    const h = await makeHarness(t);
    const target = join(h.dir, 'plant-target.txt');
    await fsp.writeFile(target, 'plant-content', { mode: 0o600 });
    // The first candidate name is deterministic: `${path}.${pid}.0.tmp`.
    await fsp.symlink(target, `${h.path}.${process.pid}.0.tmp`);
    const store = h.store();
    await store.persist(PAIR); // O_EXCL|O_NOFOLLOW refuses the plant; the next seq succeeds
    assert.equal(await fsp.readFile(target, 'utf8'), 'plant-content');
    const loaded = await store.load();
    assert.equal(loaded?.access_token, PAIR.access_token);
  },
);

test(
  'SEC-T13: persist fails closed when every tmp candidate is occupied, targets untouched',
  {
    skip: symlinkSkip,
  },
  async (t) => {
    const h = await makeHarness(t);
    const target = join(h.dir, 'plant-target.txt');
    await fsp.writeFile(target, 'plant-content', { mode: 0o600 });
    for (let seq = 0; seq < 3; seq += 1) {
      await fsp.symlink(target, `${h.path}.${process.pid}.${seq}.tmp`);
    }
    await assertAuthError(h.store().persist(PAIR), 'NOT saved', '*.tmp');
    assert.equal(await fsp.readFile(target, 'utf8'), 'plant-content');
    await assert.rejects(fsp.access(h.path)); // the token file was never created
  },
);

// ---------------------------------------------------------------------------
// Atomicity of persist (crash / failure between tmp write and rename)
// ---------------------------------------------------------------------------

test('a rename failure leaves the previous pair intact and the store recovers on retry', async (t) => {
  const h = await makeHarness(t);
  let failNext = false;
  const faultyFs: TokenFs = {
    ...h.fs,
    rename: (oldPath, newPath) => {
      if (failNext) {
        failNext = false;
        return Promise.reject(Object.assign(new Error('injected'), { code: 'EIO' }));
      }
      return h.fs.rename(oldPath, newPath);
    },
  };
  const store = h.store({ fs: faultyFs });
  await store.persist(PAIR); // old pair on disk

  failNext = true;
  const newer: TokenPair = { ...PAIR, access_token: 'access-2', version: 1 };
  await assertAuthError(store.persist(newer), h.path, 'in memory');

  // Old pair intact — the crash-window invariant.
  const loaded = await store.load();
  assert.equal(loaded?.access_token, 'access-1');

  // The failed tmp file was cleaned up.
  const leftovers = (await fsp.readdir(h.dir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);

  // A subsequent persist succeeds.
  await store.persist(newer);
  assert.equal((await store.load())?.access_token, 'access-2');
});

test('stray tmp leftovers from a dead process never block persist or load', async (t) => {
  const h = await makeHarness(t);
  // kill-9 leftovers: same prefix shape, dead PID.
  await fsp.writeFile(`${h.path}.99999.0.tmp`, 'half-written', { mode: 0o600 });
  await fsp.writeFile(`${h.path}.99999.7.tmp`, '', { mode: 0o600 });
  const store = h.store();
  await store.persist(PAIR);
  assert.equal((await store.load())?.access_token, PAIR.access_token);
});

// ---------------------------------------------------------------------------
// PLAT-1: win32 rename-over-open-file semantics
// ---------------------------------------------------------------------------

function renameFailingFs(base: TokenFs, codes: string[]): TokenFs {
  return {
    ...base,
    rename: (oldPath, newPath) => {
      const code = codes.shift();
      if (code !== undefined) {
        return Promise.reject(Object.assign(new Error(`injected ${code}`), { code }));
      }
      return base.rename(oldPath, newPath);
    },
  };
}

test('PLAT-1: win32 rename EPERM is retried briefly and then succeeds', async (t) => {
  const h = await makeHarness(t);
  const store = h.store({ platform: 'win32', fs: renameFailingFs(h.fs, ['EPERM', 'EBUSY']) });
  await store.persist(PAIR);
  assert.deepEqual(h.sleep.calls, [WIN32_RENAME_DELAY_MS, WIN32_RENAME_DELAY_MS]);
  assert.equal((await store.load())?.access_token, PAIR.access_token);
});

test('PLAT-1: persistent win32 rename failure surfaces a typed auth error after bounded retries', async (t) => {
  const h = await makeHarness(t);
  const codes = Array.from({ length: WIN32_RENAME_ATTEMPTS }, () => 'EPERM');
  const store = h.store({ platform: 'win32', fs: renameFailingFs(h.fs, codes) });
  await assertAuthError(
    store.persist(PAIR),
    h.path,
    'holding the file open',
    'in memory for this session only',
  );
  // attempts - 1 sleeps between attempts, no more.
  assert.equal(h.sleep.calls.length, WIN32_RENAME_ATTEMPTS - 1);
  // tmp file cleaned up, token file never created.
  const leftovers = (await fsp.readdir(h.dir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  await assert.rejects(fsp.access(h.path));
});

test('PLAT-1: rename failures are NOT retried on POSIX platforms', async (t) => {
  const h = await makeHarness(t);
  const store = h.store({ platform: 'linux', fs: renameFailingFs(h.fs, ['EPERM']) });
  await assertAuthError(store.persist(PAIR), h.path);
  assert.equal(h.sleep.calls.length, 0); // one attempt, no retry sleeps
});

// ---------------------------------------------------------------------------
// withLock: creation, content, release (docs/02 §4A)
// ---------------------------------------------------------------------------

test('withLock creates the lock 0600 with {pid, timestamp}, removes it on success and on error', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  let observed: { pid: number; timestamp: number } | undefined;
  const result = await store.withLock(async () => {
    assert.equal(await h.mode(h.lockPath), 0o600);
    observed = JSON.parse(await fsp.readFile(h.lockPath, 'utf8')) as {
      pid: number;
      timestamp: number;
    };
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(observed?.pid, process.pid);
  assert.equal(observed?.timestamp, 1_000_000);
  await assert.rejects(fsp.access(h.lockPath)); // released on success

  await assert.rejects(
    store.withLock(() => Promise.reject(new Error('boom'))),
    /boom/,
  );
  await assert.rejects(fsp.access(h.lockPath)); // released on failure too
});

// ---------------------------------------------------------------------------
// AUTH-5 / AUTH-7: the stale-lock fail-closed matrix
// ---------------------------------------------------------------------------

test('AUTH-5: a fresh lock of a live process is never broken — wait, then fail closed', async (t) => {
  const h = await makeHarness(t);
  await writeLockFile(h.lockPath, JSON.stringify({ pid: 4242, timestamp: h.clock.now() }));
  const store = h.store({ isPidAlive: () => true });
  let ran = false;
  await assertAuthError(
    store.withLock(() => {
      ran = true;
      return Promise.resolve();
    }),
    h.lockPath,
    'failing closed',
    'double refresh',
  );
  assert.equal(ran, false);
  assert.equal(h.sleep.calls.length, LOCK_WAIT_MS / LOCK_POLL_MS); // full budget, no real waiting
  await fsp.access(h.lockPath); // the foreign lock is left in place
});

test('AUTH-5: an expired lock of a LIVE process is never reclaimed', async (t) => {
  const h = await makeHarness(t);
  await writeLockFile(
    h.lockPath,
    JSON.stringify({ pid: 4242, timestamp: h.clock.now() - LOCK_STALE_MS * 10 }),
  );
  const store = h.store({ isPidAlive: () => true });
  let ran = false;
  await assertAuthError(
    store.withLock(() => {
      ran = true;
      return Promise.resolve();
    }),
    'failing closed',
  );
  assert.equal(ran, false);
  await fsp.access(h.lockPath); // still there
});

test('AUTH-5: an expired lock with our own pid that this process does not hold is reclaimed', async (t) => {
  // A container restarts as pid 1 every time, so the leftover names a pid that is alive: us.
  const h = await makeHarness(t);
  await writeLockFile(
    h.lockPath,
    JSON.stringify({ pid: process.pid, timestamp: h.clock.now() - LOCK_STALE_MS }),
  );
  let ran = false;
  await h.store({ isPidAlive: () => true }).withLock(() => {
    ran = true;
    return Promise.resolve();
  });
  assert.equal(ran, true);
  assert.equal(h.sleep.calls.length, 0);
});

test('AUTH-5: our own lock held by another store instance is never reclaimed, however old', async (t) => {
  const h = await makeHarness(t);
  const second = h.store({ isPidAlive: () => true });
  await h.store().withLock(async () => {
    h.clock.advance(LOCK_STALE_MS * 10);
    await assertAuthError(
      second.withLock(() => Promise.resolve()),
      'failing closed',
    );
  });
  await second.withLock(() => Promise.resolve()); // free again once released
});

test('AUTH-5: a lock that is both expired AND provably dead is reclaimed immediately', async (t) => {
  const h = await makeHarness(t);
  await writeLockFile(
    h.lockPath,
    JSON.stringify({ pid: 4242, timestamp: h.clock.now() - LOCK_STALE_MS }),
  );
  const store = h.store({ isPidAlive: () => false });
  let lockDuringFn: { pid: number } | undefined;
  await store.withLock(async () => {
    lockDuringFn = JSON.parse(await fsp.readFile(h.lockPath, 'utf8')) as { pid: number };
  });
  assert.equal(lockDuringFn?.pid, process.pid); // reclaimed and re-stamped as ours
  assert.equal(h.sleep.calls.length, 0); // no waiting needed
  await assert.rejects(fsp.access(h.lockPath)); // released afterwards
});

test('AUTH-5: a dead process’s FRESH lock is reclaimed only after it crosses the staleness line', async (t) => {
  const h = await makeHarness(t);
  await writeLockFile(h.lockPath, JSON.stringify({ pid: 4242, timestamp: h.clock.now() }));
  const store = h.store({ isPidAlive: () => false });
  let ran = false;
  await store.withLock(() => {
    ran = true;
    return Promise.resolve();
  });
  assert.equal(ran, true);
  // fakeSleep advances the clock LOCK_POLL_MS per poll: the lock becomes stale only
  // after LOCK_STALE_MS of (simulated) waiting — never earlier, and with no real delay.
  assert.equal(h.sleep.calls.length, LOCK_STALE_MS / LOCK_POLL_MS);
});

test('AUTH-5: an unreadable/corrupt lock (kill-9 mid-write) fails closed and is left in place', async (t) => {
  const h = await makeHarness(t);
  await writeLockFile(h.lockPath, '{"pid": 42'); // truncated JSON
  const store = h.store({ isPidAlive: () => false });
  await assertAuthError(
    store.withLock(() => Promise.resolve()),
    'failing closed',
  );
  assert.equal(await fsp.readFile(h.lockPath, 'utf8'), '{"pid": 42'); // untouched
});

test('AUTH-7: a future-timestamped lock (peer clock skew) is never considered stale', async (t) => {
  const h = await makeHarness(t);
  // Peer's clock runs far ahead: timestamp beyond our whole wait budget. Age stays
  // negative → never stale, even though the pid is provably dead.
  await writeLockFile(
    h.lockPath,
    JSON.stringify({ pid: 4242, timestamp: h.clock.now() + LOCK_WAIT_MS * 10 }),
  );
  const store = h.store({ isPidAlive: () => false });
  await assertAuthError(
    store.withLock(() => Promise.resolve()),
    'failing closed',
  );
  await fsp.access(h.lockPath);
});

test('AUTH-5: a reclaimer that judged the stale lock late never deletes the lock that replaced it', async (t) => {
  const h = await makeHarness(t);
  const isPidAlive = (pid: number): boolean => pid !== 4242;
  await writeLockFile(
    h.lockPath,
    JSON.stringify({ pid: 4242, timestamp: h.clock.now() - LOCK_STALE_MS }),
  );
  let holders = 0;
  let maxHolders = 0;
  const hold = async (until: Promise<void>): Promise<void> => {
    holders += 1;
    maxHolders = Math.max(maxHolders, holders);
    await until;
    holders -= 1;
  };

  let releaseFast: () => void = () => undefined;
  const fastMayFinish = new Promise<void>((resolve) => {
    releaseFast = resolve;
  });
  let fastDone: Promise<void> | undefined;
  /** Runs the faster peer up to the point where it holds the lock. */
  const runFastPeer = (): Promise<void> =>
    new Promise((resolve, reject) => {
      fastDone = h.store({ isPidAlive }).withLock(() => {
        resolve();
        return hold(fastMayFinish);
      });
      fastDone.catch(reject);
    });

  // The slower process reads the stale lock; before it can act on what it read, the faster one
  // reclaims that lock and takes its own.
  const slowFs: TokenFs = {
    ...h.fs,
    async open(path, flags, mode) {
      const handle = await h.fs.open(path, flags, mode);
      if (path !== h.lockPath || (flags & FSC.O_CREAT) !== 0 || fastDone !== undefined) {
        return handle;
      }
      return {
        readFile: (options) => handle.readFile(options),
        writeFile: (data, options) => handle.writeFile(data, options),
        stat: () => handle.stat(),
        sync: () => handle.sync(),
        async close() {
          await handle.close();
          await runFastPeer();
        },
      };
    },
  };
  const slow = h.store({
    isPidAlive,
    fs: slowFs,
    sleep: async (ms) => {
      releaseFast();
      await fastDone;
      return h.sleep.fn(ms);
    },
  });
  await slow.withLock(() => hold(Promise.resolve()));

  assert.equal(maxHolders, 1, 'the two processes never hold the lock together');
  assert.equal(h.sleep.calls.length, 1, 'the slower process waited for the faster one');
  assert.deepEqual(await fsp.readdir(h.dir), [], 'neither the lock nor the mutex is left');
});

test('AUTH-5: a reclaim mutex left by a crash fails closed and is named, nothing is removed', async (t) => {
  const h = await makeHarness(t);
  const stale = JSON.stringify({ pid: 4242, timestamp: h.clock.now() - LOCK_STALE_MS });
  await writeLockFile(h.lockPath, stale);
  await writeLockFile(`${h.lockPath}.reclaim`, '');
  const store = h.store({ isPidAlive: () => false });
  await assertAuthError(
    store.withLock(() => Promise.resolve()),
    'failing closed',
    `${h.lockPath}.reclaim`,
  );
  assert.equal(await fsp.readFile(h.lockPath, 'utf8'), stale);
  await fsp.access(`${h.lockPath}.reclaim`);
});

test('AUTH-5: losing the O_EXCL race means waiting for the winner, then acquiring cleanly', async (t) => {
  const h = await makeHarness(t);
  // The "winner" holds a real lock; our first create loses with EEXIST. After three
  // polls the winner releases (the sleep side effect), and we acquire for real.
  await writeLockFile(h.lockPath, JSON.stringify({ pid: 4242, timestamp: h.clock.now() }));
  let polls = 0;
  const sleepWithRelease = async (ms: number): Promise<void> => {
    polls += 1;
    if (polls === 3) await fsp.unlink(h.lockPath);
    return h.sleep.fn(ms);
  };
  const store = h.store({ isPidAlive: () => true, sleep: sleepWithRelease });
  let ran = false;
  await store.withLock(() => {
    ran = true;
    return Promise.resolve();
  });
  assert.equal(ran, true);
  assert.equal(polls, 3);
});

test('AUTH-5: release leaves a lock that no longer looks like ours and warns instead', async (t) => {
  const h = await makeHarness(t);
  const foreign = JSON.stringify({ pid: 4242, timestamp: 123 });
  const store = h.store();
  await store.withLock(async () => {
    // Simulate a peer that (wrongly) reclaimed our lock mid-critical-section.
    await fsp.rm(h.lockPath);
    await writeLockFile(h.lockPath, foreign);
  });
  assert.equal(await fsp.readFile(h.lockPath, 'utf8'), foreign); // left in place
  assert.equal(h.warnings.filter((w) => w.includes('not removing the refresh lock')).length, 1);
});

test(
  'SEC-T13: a symlinked lock file is never followed — fail closed, target intact',
  {
    skip: noFollowSkip,
  },
  async (t) => {
    const h = await makeHarness(t);
    const target = join(h.dir, 'lock-target.json');
    const targetContent = JSON.stringify({ pid: 99999, timestamp: 0 }); // would look stale+dead
    await fsp.writeFile(target, targetContent, { mode: 0o600 });
    await fsp.symlink(target, h.lockPath);
    const store = h.store({ isPidAlive: () => false });
    // O_NOFOLLOW makes the read fail → 'unreadable' → never reclaimed, fail closed.
    await assertAuthError(
      store.withLock(() => Promise.resolve()),
      'failing closed',
    );
    assert.equal(await fsp.readFile(target, 'utf8'), targetContent);
    assert.equal((await fsp.lstat(h.lockPath)).isSymbolicLink(), true);
  },
);

test('withLock returns the callback value and rethrows its error unchanged', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  assert.equal(await store.withLock(() => Promise.resolve(42)), 42);
  const boom = new Error('kaboom');
  await assert.rejects(
    store.withLock(() => Promise.reject(boom)),
    (err: unknown) => err === boom,
  );
});

// ---------------------------------------------------------------------------
// Version migration (docs/05 §8.7) and the revision counter
// ---------------------------------------------------------------------------

test('migration: a legacy file without "version" loads and the next persist stamps version 1', async (t) => {
  const h = await makeHarness(t);
  await fsp.writeFile(
    h.path,
    JSON.stringify({ access_token: 'legacy', obtained_at: 1, expires_in: 3600 }),
    { mode: 0o600 },
  );
  const store = h.store();
  const legacy = await store.load();
  assert.ok(legacy !== null);
  assert.equal(legacy.access_token, 'legacy');
  assert.equal(legacy.version, undefined); // no revision recorded yet

  await store.persist(legacy);
  const raw = JSON.parse(await fsp.readFile(h.path, 'utf8')) as Record<string, unknown>;
  assert.equal(raw['version'], 1);
});

const ACCOUNT = { id: '42', username: 'some_user' };

/** What 0.9.0 and older accept: the schema gate at its old value, 1. */
function assertLoadsInVersion1Reader(text: string): void {
  const raw = JSON.parse(text) as Record<string, unknown>;
  assert.ok(typeof raw['version'] === 'number' && raw['version'] <= 1, 'refused by 0.9.0');
}

test('PIN-2: a pair without an account is written byte for byte as 0.9.0 wrote it', async (t) => {
  const h = await makeHarness(t);
  await h.store().persist({ ...PAIR, version: 4 });
  assert.equal(
    await fsp.readFile(h.path, 'utf8'),
    '{\n  "version": 1,\n  "revision": 5,\n  "access_token": "access-1",\n' +
      '  "obtained_at": 1000000,\n  "expires_in": 7200,\n  "refresh_token": "refresh-1"\n}\n',
  );
});

test('PIN-2: a refresh stays version 1 without an account and version 2 with one', async (t) => {
  for (const [version, account] of [
    [1, undefined],
    [2, ACCOUNT],
  ] as const) {
    const h = await makeHarness(t);
    const before = { version, revision: 4, ...PAIR, ...(account && { account }) };
    await fsp.writeFile(h.path, JSON.stringify(before), { mode: 0o600 });
    const clock = fakeClock();
    clock.advance(PAIR.obtained_at + 7_200_000);
    const machine = createRefreshMachine({
      clock,
      store: h.store(),
      refreshHttp: () =>
        Promise.resolve({
          ok: true,
          token: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 },
        }),
    });
    assert.equal(await machine.getAccessToken(), 'access-2');

    const text = await fsp.readFile(h.path, 'utf8');
    const raw = JSON.parse(text) as Record<string, unknown>;
    assert.equal(raw['access_token'], 'access-2');
    assert.equal(raw['version'], version);
    assert.deepEqual(raw['account'], account);
    if (account === undefined) assertLoadsInVersion1Reader(text);
    else assert.throws(() => assertLoadsInVersion1Reader(text), /refused by 0\.9\.0/);
  }
});

test('PIN-2: the account survives a persist and a load', async (t) => {
  const h = await makeHarness(t);
  await h.store().persist({ ...PAIR, account: ACCOUNT });
  assert.deepEqual((await h.store().load())?.account, ACCOUNT);
});

test('PIN-3: a malformed account reads as not recorded and leaves the token usable', async (t) => {
  const h = await makeHarness(t);
  const malformed: unknown[] = [
    null,
    'some_user',
    [],
    { id: '42' },
    { username: 'some_user' },
    { id: 42, username: 'some_user' },
    { id: '42x', username: 'some_user' },
    { id: '42', username: 'evil\u001b[2Jtext' },
    { id: '42', username: '@some_user' },
  ];
  for (const account of malformed) {
    await fsp.writeFile(
      h.path,
      JSON.stringify({ version: 2, access_token: 'a', obtained_at: 1, expires_in: 60, account }),
      { mode: 0o600 },
    );
    const pair = await h.store().load();
    assert.equal(pair?.access_token, 'a');
    assert.equal(Object.hasOwn(pair, 'account'), false, JSON.stringify(account));
  }
});

const SCOPES = ['tweet.read', 'users.read', 'offline.access'];

test('AUTH-24: recorded scopes round-trip and make the file version 2', async (t) => {
  const h = await makeHarness(t);
  await h.store().persist({ ...PAIR, scopes: SCOPES });
  assert.deepEqual((await h.store().load())?.scopes, SCOPES);
  const raw = JSON.parse(await fsp.readFile(h.path, 'utf8')) as Record<string, unknown>;
  assert.equal(raw['version'], 2);
  assert.deepEqual(raw['scopes'], SCOPES);
});

test('AUTH-24: a refresh keeps recorded scopes and never records the ones X returns', async (t) => {
  for (const scopes of [undefined, SCOPES]) {
    const h = await makeHarness(t);
    await h.store().persist({ ...PAIR, ...(scopes && { scopes }) });
    const clock = fakeClock();
    clock.advance(PAIR.obtained_at + 7_200_000);
    const token = {
      access_token: 'access-2',
      refresh_token: 'refresh-2',
      expires_in: 7200,
      scope: 'tweet.read dm.write',
    };
    const machine = createRefreshMachine({
      clock,
      store: h.store(),
      refreshHttp: () => Promise.resolve({ ok: true, token }),
    });
    assert.equal(await machine.getAccessToken(), 'access-2');

    const text = await fsp.readFile(h.path, 'utf8');
    const raw = JSON.parse(text) as Record<string, unknown>;
    assert.equal(raw['access_token'], 'access-2');
    assert.equal(raw['version'], scopes === undefined ? 1 : 2);
    assert.deepEqual(raw['scopes'], scopes);
    assert.doesNotMatch(text, /dm\.write/);
    if (scopes === undefined) assertLoadsInVersion1Reader(text);
  }
});

test('AUTH-24: a damaged scope list reads as not recorded and leaves the token usable', async (t) => {
  const h = await makeHarness(t);
  const damaged: unknown[] = [
    null,
    'tweet.read',
    {},
    [],
    ['tweet.read', 7],
    ['tweet.read', ''],
    ['tweet.read', 'evil\u001b[2Jtext'],
    ['tweet.read users.read'],
    ['x'.repeat(65)],
    Array.from({ length: 65 }, (_, i) => `scope.${String(i)}`),
  ];
  for (const scopes of damaged) {
    await fsp.writeFile(
      h.path,
      JSON.stringify({ version: 2, access_token: 'a', obtained_at: 1, expires_in: 60, scopes }),
      { mode: 0o600 },
    );
    const pair = await h.store().load();
    assert.equal(pair?.access_token, 'a');
    assert.equal(Object.hasOwn(pair, 'scopes'), false, JSON.stringify(scopes));
  }
  assert.deepEqual(parseTokenScopes(['tweet.read', 'tweet.read']), ['tweet.read']);
});

test('migration: a FUTURE schema version fails closed with upgrade remediation, file untouched', async (t) => {
  const h = await makeHarness(t);
  const futureBody = JSON.stringify({
    version: 999,
    access_token: 'from-the-future',
    obtained_at: 1,
    expires_in: 3600,
  });
  await fsp.writeFile(h.path, futureBody, { mode: 0o600 });
  await assertAuthError(
    h.store().load(),
    h.path,
    'version 999',
    'upgrade this server',
    'not downgraded',
  );
  assert.equal(await fsp.readFile(h.path, 'utf8'), futureBody); // never touched
});

test('the revision counter bumps monotonically across persist/load cycles', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  await store.persist(PAIR); // pair.version undefined → revision 1
  const first = await store.load();
  assert.ok(first !== null);
  assert.equal(first.version, 1);
  await store.persist(first); // revision 1 → 2
  const second = await store.load();
  assert.equal(second?.version, 2);
});

// ---------------------------------------------------------------------------
// Fault injection through the TokenFs seam: every errno path surfaces as a
// typed auth error (or a warning) naming the path and the code — never a raw
// throw. These failures cannot be produced safely on a healthy filesystem.
// ---------------------------------------------------------------------------

/** A Node-style errno error for fault injection through the `TokenFs` seam. */
function errWithCode(code: string): Error {
  return Object.assign(new Error(`injected ${code}`), { code });
}

test('a mkdir failure without an errno code maps to "unknown error" on the directory', async (t) => {
  const h = await makeHarness(t);
  // A bare Error with no `code` at all — errCode() must fall back, not crash.
  const faultyFs: TokenFs = { ...h.fs, mkdir: () => Promise.reject(new Error('spun down')) };
  await assertAuthError(
    h.store({ fs: faultyFs }).load(),
    h.dir,
    'Cannot create the token directory',
    'unknown error',
  );
});

test('a directory stat failure maps to a typed "Cannot inspect" auth error', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    stat: (path) => (path === h.dir ? Promise.reject(errWithCode('EACCES')) : h.fs.stat(path)),
  };
  await assertAuthError(
    h.store({ fs: faultyFs }).load(),
    h.dir,
    'Cannot inspect the token directory',
    'EACCES',
  );
});

test('load: EMLINK on open is refused as a symbolic link, exactly like ELOOP', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = { ...h.fs, open: () => Promise.reject(errWithCode('EMLINK')) };
  await assertAuthError(
    h.store({ fs: faultyFs }).load(),
    h.path,
    'symbolic link',
    'Replace it with a regular file',
  );
});

test('load: any other open failure maps to a typed "Cannot open" auth error', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = { ...h.fs, open: () => Promise.reject(errWithCode('EACCES')) };
  await assertAuthError(
    h.store({ fs: faultyFs }).load(),
    h.path,
    'Cannot open the token file',
    'EACCES',
  );
});

test('load: a read failure on the open handle maps to a typed "Cannot read" auth error', async (t) => {
  const h = await makeHarness(t);
  await h.store().persist(PAIR); // the open itself must succeed — only the read fails
  const faultyFs: TokenFs = {
    ...h.fs,
    open: async (path, flags, mode) => {
      const handle = await h.fs.open(path, flags, mode);
      return {
        readFile: () => Promise.reject(errWithCode('EIO')),
        writeFile: (data, options) => handle.writeFile(data, options),
        stat: () => handle.stat(),
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
  };
  await assertAuthError(
    h.store({ fs: faultyFs }).load(),
    h.path,
    'Cannot read the token file',
    'EIO',
  );
});

test('AUTH-9: valid JSON that is not an object fails closed as corruption', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  for (const body of ['[1, 2, 3]', '"just a string"', 'null']) {
    await fsp.writeFile(h.path, body, { mode: 0o600 });
    await assertAuthError(store.load(), h.path, 'does not contain a JSON object', 'left untouched');
    assert.equal(await fsp.readFile(h.path, 'utf8'), body); // never rewritten
  }
});

test('AUTH-9: a malformed "version" field fails closed, file untouched', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  for (const version of [-1, 1.5, 'two']) {
    const body = JSON.stringify({ version, access_token: 'a', obtained_at: 1, expires_in: 3600 });
    await fsp.writeFile(h.path, body, { mode: 0o600 });
    await assertAuthError(store.load(), h.path, 'has a malformed "version" field');
    assert.equal(await fsp.readFile(h.path, 'utf8'), body);
  }
});

test('AUTH-9: a malformed "refresh_token" field fails closed', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  for (const refreshToken of ['', 42]) {
    const body = JSON.stringify({
      version: 1,
      access_token: 'a',
      obtained_at: 1,
      expires_in: 3600,
      refresh_token: refreshToken,
    });
    await fsp.writeFile(h.path, body, { mode: 0o600 });
    await assertAuthError(store.load(), h.path, 'has a malformed "refresh_token" field');
  }
});

test('persist: a tmp-file open failure that is not EEXIST fails closed with "NOT saved"', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    open: (path, flags, mode) =>
      path.endsWith('.tmp') ? Promise.reject(errWithCode('EACCES')) : h.fs.open(path, flags, mode),
  };
  await assertAuthError(
    h.store({ fs: faultyFs }).persist(PAIR),
    h.path,
    'Cannot create a temporary file next to',
    'NOT saved',
  );
  await assert.rejects(fsp.access(h.path)); // the token file was never created
});

test('persist: a tmp-file write failure cleans up the tmp file and fails closed', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    open: async (path, flags, mode) => {
      const handle = await h.fs.open(path, flags, mode);
      if (!path.endsWith('.tmp')) return handle;
      return {
        readFile: (options) => handle.readFile(options),
        writeFile: () => Promise.reject(errWithCode('ENOSPC')),
        stat: () => handle.stat(),
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
  };
  await assertAuthError(
    h.store({ fs: faultyFs }).persist(PAIR),
    h.path,
    'Cannot write the token file next to',
    'ENOSPC',
    'NOT saved',
  );
  const leftovers = (await fsp.readdir(h.dir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []); // the half-written tmp file was unlinked
  await assert.rejects(fsp.access(h.path));
});

test('a rename failure without an errno code reports "unknown error" sans win32 hint', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = { ...h.fs, rename: () => Promise.reject(new Error('no errno')) };
  const err = await assertAuthError(
    h.store({ fs: faultyFs }).persist(PAIR),
    h.path,
    '(unknown error).', // errCode fallback + the POSIX sentence ending
    'in memory for this session only',
  );
  assert.ok(!err.message.includes('holding the file open')); // the win32 hint stays win32-only
});

test('PLAT-1: EACCES and EEXIST are also retryable win32 rename failures', async (t) => {
  const h = await makeHarness(t);
  const store = h.store({ platform: 'win32', fs: renameFailingFs(h.fs, ['EACCES', 'EEXIST']) });
  await store.persist(PAIR);
  assert.deepEqual(h.sleep.calls, [WIN32_RENAME_DELAY_MS, WIN32_RENAME_DELAY_MS]);
  assert.equal((await store.load())?.access_token, PAIR.access_token);
});

test('PLAT-1: a non-retryable win32 rename failure surfaces immediately, no retries', async (t) => {
  const h = await makeHarness(t);
  const store = h.store({ platform: 'win32', fs: renameFailingFs(h.fs, ['EIO']) });
  await assertAuthError(store.persist(PAIR), h.path, 'EIO', 'holding the file open');
  assert.equal(h.sleep.calls.length, 0);
});

test('withLock: a lock-create failure that is not EEXIST fails closed before running fn', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    open: (path, flags, mode) =>
      path === h.lockPath && (flags & FSC.O_CREAT) !== 0
        ? Promise.reject(errWithCode('EACCES'))
        : h.fs.open(path, flags, mode),
  };
  let ran = false;
  await assertAuthError(
    h.store({ fs: faultyFs }).withLock(() => {
      ran = true;
      return Promise.resolve();
    }),
    h.lockPath,
    'Cannot create the refresh lock',
    'EACCES',
  );
  assert.equal(ran, false);
});

test('withLock: a lock write failure removes the half-written lock and fails closed', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    open: async (path, flags, mode) => {
      const handle = await h.fs.open(path, flags, mode);
      if (path !== h.lockPath) return handle;
      return {
        readFile: (options) => handle.readFile(options),
        writeFile: () => Promise.reject(errWithCode('ENOSPC')),
        stat: () => handle.stat(),
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
  };
  let ran = false;
  await assertAuthError(
    h.store({ fs: faultyFs }).withLock(() => {
      ran = true;
      return Promise.resolve();
    }),
    h.lockPath,
    'Cannot write the refresh lock',
    'ENOSPC',
  );
  assert.equal(ran, false);
  await assert.rejects(fsp.access(h.lockPath)); // the half-written lock was unlinked
});

test('release: a lock that vanished during the critical section is ignored silently', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  await store.withLock(async () => {
    await fsp.unlink(h.lockPath); // e.g. an operator "cleaning up" mid-refresh
  });
  assert.deepEqual(h.warnings, []); // gone means nothing to release — no warning
});

test('release: an unreadable lock at release time is left in place with a warning', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    // Creation (O_CREAT) succeeds; only the attribution read at release fails.
    open: (path, flags, mode) =>
      path === h.lockPath && (flags & FSC.O_CREAT) === 0
        ? Promise.reject(errWithCode('EACCES'))
        : h.fs.open(path, flags, mode),
  };
  const store = h.store({ fs: faultyFs });
  let ran = false;
  await store.withLock(() => {
    ran = true;
    return Promise.resolve();
  });
  assert.equal(ran, true);
  assert.equal(h.warnings.filter((w) => w.includes('not removing the refresh lock')).length, 1);
  await fsp.access(h.lockPath); // never removed — cannot be attributed (AUTH-5)
});

test('release: an unlink failure warns with the errno; ENOENT stays silent', async (t) => {
  const h = await makeHarness(t);
  const eaccesFs: TokenFs = {
    ...h.fs,
    unlink: (path) =>
      path === h.lockPath ? Promise.reject(errWithCode('EACCES')) : h.fs.unlink(path),
  };
  await h.store({ fs: eaccesFs }).withLock(() => Promise.resolve());
  const unlinkWarnings = h.warnings.filter((w) => w.includes('could not remove the refresh lock'));
  assert.equal(unlinkWarnings.length, 1);
  assert.ok(unlinkWarnings[0]?.includes('EACCES'));

  // ENOENT from unlink means a concurrent removal — losing that race is not a problem.
  await fsp.unlink(h.lockPath); // clear the lock the EACCES run left behind
  const enoentFs: TokenFs = {
    ...h.fs,
    unlink: (path) =>
      path === h.lockPath ? Promise.reject(errWithCode('ENOENT')) : h.fs.unlink(path),
  };
  await h.store({ fs: enoentFs }).withLock(() => Promise.resolve());
  assert.equal(h.warnings.length, unlinkWarnings.length); // no new warning
});

test('the default warn sink is console.warn when no override is injected', async (t) => {
  const h = await makeHarness(t);
  const warned = t.mock.method(console, 'warn', () => undefined);
  const store = createFileTokenStore({
    path: h.path,
    clock: h.clock,
    sleep: h.sleep.fn,
    platform: 'win32', // triggers the PLAT-2 one-time degradation warnings
    fs: h.fs,
  });
  await store.persist(PAIR);
  assert.ok(warned.mock.calls.length >= 1);
  const messages = warned.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(messages.some((m) => m.includes('PLAT-2')));
});

// ---------------------------------------------------------------------------
// errCode() fallback: fs failures that carry NO errno at all
//
// Every typed error above interpolates `errCode(err) ?? 'unknown error'`. The fallback
// arm matters because a `TokenFs` rejection is not guaranteed to be a Node errno error
// (a wrapping seam, a FUSE/network mount or a future Node major can reject with a bare
// Error) — and a bare Error must still surface as the SAME typed `auth` error with the
// same remediation, never as an "undefined" in the message or an unhandled crash.
// ---------------------------------------------------------------------------

/** A rejection with no `code` property at all — the shape errCode() cannot classify. */
function bareError(): Error {
  return new Error('no errno here');
}

/** `base` with every handle opened for `predicate` paths failing the given operation. */
function handleFailingFs(
  base: TokenFs,
  predicate: (path: string) => boolean,
  failing: 'readFile' | 'writeFile',
): TokenFs {
  return {
    ...base,
    open: async (path, flags, mode) => {
      const handle = await base.open(path, flags, mode);
      if (!predicate(path)) return handle;
      return {
        readFile: (options) =>
          failing === 'readFile' ? Promise.reject(bareError()) : handle.readFile(options),
        writeFile: (data, options) =>
          failing === 'writeFile' ? Promise.reject(bareError()) : handle.writeFile(data, options),
        stat: () => handle.stat(),
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
  };
}

test('a directory stat failure without an errno code maps to "unknown error" on the directory', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    stat: (path) => (path === h.dir ? Promise.reject(bareError()) : h.fs.stat(path)),
  };
  const err = await assertAuthError(
    h.store({ fs: faultyFs }).load(),
    h.dir,
    'Cannot inspect the token directory',
    '(unknown error)',
    'Check the configured token file path',
  );
  assert.ok(!err.message.includes('undefined')); // the fallback, never a stringified hole
});

test('AUTH-9: load failures without an errno code report "unknown error" and keep the authorize hint', async (t) => {
  const h = await makeHarness(t);

  // The open itself rejects without a code: not ENOENT (so not "no token"), not a
  // symlink refusal — the generic "Cannot open" path with the re-authorize instruction.
  const openFails: TokenFs = { ...h.fs, open: () => Promise.reject(bareError()) };
  await assertAuthError(
    h.store({ fs: openFails }).load(),
    h.path,
    'Cannot open the token file',
    '(unknown error)',
    'npx x-mcp-ai authorize',
  );

  // The open succeeds and only the read on the handle rejects without a code.
  await h.store().persist(PAIR);
  const readFails = handleFailingFs(h.fs, (path) => path === h.path, 'readFile');
  await assertAuthError(
    h.store({ fs: readFails }).load(),
    h.path,
    'Cannot read the token file',
    '(unknown error)',
    'npx x-mcp-ai authorize',
  );
  assert.equal((await h.store().load())?.access_token, PAIR.access_token); // file untouched
});

test('persist: tmp-file open/write failures without an errno code report "unknown error" and "NOT saved"', async (t) => {
  const h = await makeHarness(t);

  // A code-less open failure is NOT the EEXIST "try the next candidate" case — it must
  // fail closed immediately rather than spin through every candidate name.
  let tmpOpens = 0;
  const openFails: TokenFs = {
    ...h.fs,
    open: (path, flags, mode) => {
      if (!path.endsWith('.tmp')) return h.fs.open(path, flags, mode);
      tmpOpens += 1;
      return Promise.reject(bareError());
    },
  };
  await assertAuthError(
    h.store({ fs: openFails }).persist(PAIR),
    h.path,
    'Cannot create a temporary file next to',
    '(unknown error)',
    'NOT saved',
  );
  assert.equal(tmpOpens, 1);
  await assert.rejects(fsp.access(h.path));

  // The tmp file opens fine and the write on its handle rejects without a code: the
  // half-written tmp file is still unlinked and the token file still never appears.
  const writeFails = handleFailingFs(h.fs, (path) => path.endsWith('.tmp'), 'writeFile');
  await assertAuthError(
    h.store({ fs: writeFails }).persist(PAIR),
    h.path,
    'Cannot write the token file next to',
    '(unknown error)',
    'NOT saved',
  );
  const leftovers = (await fsp.readdir(h.dir)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  await assert.rejects(fsp.access(h.path));
});

test('AUTH-5: lock create/write failures without an errno code fail closed with "unknown error"', async (t) => {
  const h = await makeHarness(t);
  let ran = 0;
  const critical = (): Promise<void> => {
    ran += 1;
    return Promise.resolve();
  };

  // O_EXCL create rejects without a code: not EEXIST, so it is not "held by a peer" —
  // it is a broken lock directory, and fn must never run without the lock.
  const createFails: TokenFs = {
    ...h.fs,
    open: (path, flags, mode) =>
      path === h.lockPath && (flags & FSC.O_CREAT) !== 0
        ? Promise.reject(bareError())
        : h.fs.open(path, flags, mode),
  };
  await assertAuthError(
    h.store({ fs: createFails }).withLock(critical),
    h.lockPath,
    'Cannot create the refresh lock',
    '(unknown error)',
    'Check the token directory',
  );

  // The lock file is created and writing `{pid, timestamp}` into it rejects without a
  // code: the empty lock is removed (a peer must not read it as "held") and fn never runs.
  const writeFails = handleFailingFs(h.fs, (path) => path === h.lockPath, 'writeFile');
  await assertAuthError(
    h.store({ fs: writeFails }).withLock(critical),
    h.lockPath,
    'Cannot write the refresh lock',
    '(unknown error)',
    'Check the token directory',
  );
  assert.equal(ran, 0);
  await assert.rejects(fsp.access(h.lockPath));
});

test('AUTH-5: release warns with "unknown error" when unlink fails without an errno code', async (t) => {
  const h = await makeHarness(t);
  const faultyFs: TokenFs = {
    ...h.fs,
    unlink: (path) => (path === h.lockPath ? Promise.reject(bareError()) : h.fs.unlink(path)),
  };
  // The critical section still completes: a failed release is an operator warning, not a
  // failure of the refresh that already happened.
  assert.equal(await h.store({ fs: faultyFs }).withLock(() => Promise.resolve('done')), 'done');
  const unlinkWarnings = h.warnings.filter((w) => w.includes('could not remove the refresh lock'));
  assert.equal(unlinkWarnings.length, 1);
  assert.ok(unlinkWarnings[0]?.includes(h.lockPath));
  assert.ok(unlinkWarnings[0]?.includes('(unknown error)'));
  assert.ok(unlinkWarnings[0]?.includes('remove it manually'));
  await fsp.access(h.lockPath); // it really was left behind for the operator
});

// --- Q17 `revoke`: clear() (docs/07 §25 REVOKE-6) ----------------------------------------

test('REVOKE-6: clear() inside withLock deletes the token file while the lock is held', async (t) => {
  const h = await makeHarness(t);
  const store = h.store();
  await store.persist(PAIR);
  const unlinked: string[] = [];
  const watched = h.store({
    fs: {
      ...h.fs,
      unlink: async (p) => {
        unlinked.push(p);
        if (p === h.path) {
          // The lock is held while the token file goes away.
          await fsp.stat(h.lockPath);
        }
        await h.fs.unlink(p);
      },
    },
  });
  assert.equal(await watched.withLock(() => watched.clear()), true);
  assert.equal(await watched.load(), null);
  assert.deepEqual(unlinked, [h.path, h.lockPath]);
  await assert.rejects(fsp.stat(h.lockPath), { code: 'ENOENT' });
});

test('REVOKE-6: clear() on a missing token file resolves false', async (t) => {
  const h = await makeHarness(t);
  assert.equal(await h.store().clear(), false);
});

test('REVOKE-6: clear() removes a corrupt token file too', async (t) => {
  const h = await makeHarness(t);
  writeFileSync(h.path, '{not json', { mode: 0o600 });
  const store = h.store();
  await assertAuthError(store.load());
  assert.equal(await store.clear(), true);
  assert.equal(await store.load(), null);
});

test('REVOKE-6: a failing unlink is a typed auth error naming the path', async (t) => {
  const h = await makeHarness(t);
  await h.store().persist(PAIR);
  const store = h.store({
    fs: {
      ...h.fs,
      unlink: (p) =>
        p === h.path
          ? Promise.reject(Object.assign(new Error('nope'), { code: 'EPERM' }))
          : h.fs.unlink(p),
    },
  });
  await assertAuthError(store.clear(), 'Cannot delete the token file', h.path, 'EPERM');
  await assert.rejects(fsp.stat(h.lockPath), { code: 'ENOENT' }, 'the lock is still released');
});

test(
  'REVOKE-6: clear() removes a symlink planted at the token path, never its target',
  { skip: symlinkSkip },
  async (t) => {
    const h = await makeHarness(t);
    const target = join(h.dir, 'elsewhere.json');
    writeFileSync(target, 'keep me', { mode: 0o600 });
    symlinkSync(target, h.path);
    assert.equal(await h.store().clear(), true);
    assert.equal(await fsp.readFile(target, 'utf8'), 'keep me');
    await assert.rejects(fsp.lstat(h.path), { code: 'ENOENT' });
  },
);
