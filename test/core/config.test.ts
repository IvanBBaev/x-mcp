// Tests for T-110 `parseConfig` — the executable form of the canonical env-var table
// (docs/02 §4). Every corner case CFG-1..8 (docs/07) is exercised and named below.

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import {
  parseConfig,
  pauseFilePath,
  envProxyInUse,
  noProxyExemptsCredentialHosts,
  DEFAULT_BASE_URL,
  DEMO_NOTICE,
} from '../../src/core/config.js';
import { XError } from '../../src/core/errors.js';

/** Assert `fn` throws a fatal `validation` XError whose message matches `re`. */
function assertFatal(fn: () => unknown, re: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(XError.is(err), 'expected an XError');
    assert.equal(err.kind, 'validation');
    assert.match(err.message, re);
    // CFG-5 — the reason must NOT carry the banner; the root prepends `x-mcp-ai: fatal:`.
    assert.doesNotMatch(err.message, /x-mcp-ai: fatal:/);
    return true;
  });
}

test('defaults: an empty env yields a valid, frozen oauth2 read-only config', () => {
  const cfg = parseConfig({});
  assert.equal(cfg.authMode, 'oauth2');
  assert.equal(cfg.policy.preset, 'read-only');
  assert.deepEqual(cfg.policy.allow, []);
  assert.deepEqual(cfg.policy.deny, []);
  assert.equal(cfg.policy.hideDenied, false);
  assert.equal(cfg.budget.mode, 'warn');
  assert.equal(Object.hasOwn(cfg.budget, 'creditUsd'), false);
  assert.deepEqual(cfg.availability, []);
  assert.equal(cfg.baseUrl, DEFAULT_BASE_URL);
  assert.equal(cfg.allowInsecureBaseUrl, false);
  assert.equal(cfg.timeoutMs, 30000);
  assert.equal(cfg.logLevel, 'info');
  assert.equal(cfg.tokenKeychain, false);
  // Frozen deeply.
  assert.ok(Object.isFrozen(cfg));
  assert.ok(Object.isFrozen(cfg.policy));
  assert.ok(Object.isFrozen(cfg.policy.allow));
  assert.ok(Object.isFrozen(cfg.warnings));
});

test('happy path: scalar vars parse into typed fields', () => {
  const cfg = parseConfig({
    X_MCP_AUTH_MODE: 'app-only',
    X_MCP_BEARER_TOKEN: 'AAAA',
    X_MCP_POLICY: 'engage',
    X_MCP_POLICY_ALLOW: 'write:content, read:user',
    X_MCP_POLICY_DENY: 'destructive:content',
    X_MCP_HIDE_DENIED: '1',
    X_MCP_CREDIT_BUDGET: '2.50',
    X_MCP_BUDGET_MODE: 'hard',
    X_MCP_AVAILABILITY: 'premium-user,enterprise',
    X_MCP_TIMEOUT_MS: '5000',
    X_MCP_LOG_LEVEL: 'debug',
  });
  assert.equal(cfg.authMode, 'app-only');
  assert.equal(cfg.bearerToken, 'AAAA');
  assert.equal(cfg.policy.preset, 'engage');
  assert.deepEqual(cfg.policy.allow, ['write:content', 'read:user']);
  assert.deepEqual(cfg.policy.deny, ['destructive:content']);
  assert.equal(cfg.policy.hideDenied, true);
  assert.equal(cfg.budget.mode, 'hard');
  assert.equal(cfg.budget.creditUsd, 2.5);
  assert.deepEqual(cfg.availability, ['premium-user', 'enterprise']);
  assert.equal(cfg.timeoutMs, 5000);
  assert.equal(cfg.logLevel, 'debug');
  // app-only mode has no default token file.
  assert.equal(Object.hasOwn(cfg, 'tokenFile'), false);
});

// --- CFG-1: leading `~` expansion; mid-string `~` untouched -----------------------------

test('CFG-1: leading ~/ and bare ~ expand; mid-string ~ is left alone', () => {
  const home = os.homedir();
  const withSlash = parseConfig({ X_MCP_MEDIA_DIR: '~/media/x' });
  assert.equal(withSlash.mediaDir, path.join(home, 'media/x'));

  const bare = parseConfig({ X_MCP_MEDIA_DIR: '~' });
  assert.equal(bare.mediaDir, home);

  // A `~` in the middle of a path is NOT a home reference — verbatim.
  const mid = parseConfig({ X_MCP_MEDIA_DIR: '/data/~backup/x' });
  assert.equal(mid.mediaDir, '/data/~backup/x');

  // Also applies to an explicit token file.
  const tok = parseConfig({ X_MCP_TOKEN_FILE: '~/creds/tokens.json' });
  assert.equal(tok.tokenFile, path.join(home, 'creds/tokens.json'));
});

// --- CFG-2: default token path when unset (dir name `x-mcp`, node:path joins) ----------

test('CFG-2: default token file uses the x-mcp config dir on the current platform', () => {
  if (process.platform === 'win32') {
    const cfg = parseConfig({ APPDATA: 'C:\\Users\\me\\AppData\\Roaming' });
    assert.equal(
      cfg.tokenFile,
      path.join('C:\\Users\\me\\AppData\\Roaming', 'x-mcp', 'tokens.json'),
    );
  } else {
    // Honors XDG_CONFIG_HOME when set.
    const xdg = parseConfig({ XDG_CONFIG_HOME: '/xdg/config' });
    assert.equal(xdg.tokenFile, path.join('/xdg/config', 'x-mcp', 'tokens.json'));
    // Falls back to ~/.config otherwise.
    const fallback = parseConfig({});
    assert.equal(fallback.tokenFile, path.join(os.homedir(), '.config', 'x-mcp', 'tokens.json'));
    // The directory is `x-mcp` — the npm name (`x-mcp-ai`) never leaks into the path.
    assert.ok(fallback.tokenFile !== undefined && !fallback.tokenFile.includes('x-mcp-ai'));
  }
});

test('CFG-2: keychain mode and non-oauth2 modes resolve no default token file', () => {
  const keychain = parseConfig({ X_MCP_TOKEN_KEYCHAIN: '1' });
  assert.equal(Object.hasOwn(keychain, 'tokenFile'), false);
  const appOnly = parseConfig({ X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'AAAA' });
  assert.equal(Object.hasOwn(appOnly, 'tokenFile'), false);
});

// --- PLAT-3: Windows-style paths survive verbatim (no hardcoded `/` joins) -------------
// These run on every platform: config never re-joins or normalises an explicit path, so
// backslashes, drive letters, and UNC prefixes must come out byte-identical on macOS too.

test('PLAT-3: a drive-letter backslash token file passes through verbatim', () => {
  const cfg = parseConfig({ X_MCP_TOKEN_FILE: 'C:\\Users\\me\\tokens.json' });
  assert.equal(cfg.tokenFile, 'C:\\Users\\me\\tokens.json');
});

test('PLAT-3: backslash media dir and UNC profiles file pass through verbatim', () => {
  const media = parseConfig({ X_MCP_MEDIA_DIR: 'D:\\media\\x' });
  assert.equal(media.mediaDir, 'D:\\media\\x');

  const unc = parseConfig({
    X_MCP_PROFILES_FILE: '\\\\server\\share\\profiles.json',
    X_MCP_PROFILE: 'work',
  });
  assert.equal(unc.profile?.file, '\\\\server\\share\\profiles.json');
});

test("PLAT-3: a literal %APPDATA% reference is NOT expanded (expansion is the shell's job)", () => {
  const cfg = parseConfig({ X_MCP_TOKEN_FILE: '%APPDATA%\\x-mcp\\tokens.json' });
  assert.equal(cfg.tokenFile, '%APPDATA%\\x-mcp\\tokens.json');
});

test('PLAT-3: a leading ~\\ expands via node:path (backslash form of CFG-1)', () => {
  const cfg = parseConfig({ X_MCP_TOKEN_FILE: '~\\creds\\tokens.json' });
  // The expected value is built with path.join itself, so the assertion is
  // platform-independent: whatever separator join picks, expansion must match it.
  assert.equal(cfg.tokenFile, path.join(os.homedir(), 'creds\\tokens.json'));
});

// --- CFG-3: profiles file vs profile selection vs direct credentials -------------------

test('CFG-3: a profiles file requires X_MCP_PROFILE', () => {
  assertFatal(
    () => parseConfig({ X_MCP_PROFILES_FILE: '~/profiles.json' }),
    /X_MCP_PROFILE is required/,
  );
});

test('CFG-3: profiles file + a direct credential is a startup error naming both sources', () => {
  assertFatal(
    () =>
      parseConfig({
        X_MCP_PROFILES_FILE: '~/profiles.json',
        X_MCP_PROFILE: 'work',
        X_MCP_BEARER_TOKEN: 'AAAA',
      }),
    /X_MCP_PROFILES_FILE.*direct credentials/s,
  );
});

test('CFG-3: a valid single profile parses (profile selection recorded, ~ expanded)', () => {
  const profilesJson = {
    work: { auth_mode: 'oauth2', policy: 'engage' },
  };
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/profiles.json', X_MCP_PROFILE: 'work' },
    profilesJson,
  );
  assert.deepEqual(cfg.profile, { file: path.join(os.homedir(), 'profiles.json'), name: 'work' });
});

test('CFG-3: the selected profile is the single source of credentials (app-only)', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'bot' },
    { bot: { auth_mode: 'app-only', bearer_token: 'AAAA' }, work: { auth_mode: 'oauth2' } },
  );
  assert.equal(cfg.authMode, 'app-only');
  assert.equal(cfg.bearerToken, 'AAAA');
  // app-only resolves no default token file, exactly as the direct env path (CFG-2).
  assert.equal(Object.hasOwn(cfg, 'tokenFile'), false);
});

test('CFG-3: an oauth2 profile supplies client id/secret and its own token file', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
    {
      work: {
        auth_mode: 'oauth2',
        client_id: 'CID',
        client_secret: 'CSEC',
        token_file: '~/work/tokens.json',
      },
    },
  );
  assert.equal(cfg.authMode, 'oauth2');
  assert.equal(cfg.oauth2.clientId, 'CID');
  assert.equal(cfg.oauth2.clientSecret, 'CSEC');
  // CFG-1 expansion applies to a profile-supplied path exactly as to X_MCP_TOKEN_FILE.
  assert.equal(cfg.tokenFile, path.join(os.homedir(), 'work/tokens.json'));
});

test('CFG-3: X_MCP_AUTH_MODE conflicting with the profile auth_mode is fatal (no silent winner)', () => {
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work', X_MCP_AUTH_MODE: 'app-only' },
        { work: { auth_mode: 'oauth2', client_id: 'CID' } },
      ),
    /X_MCP_AUTH_MODE=app-only conflicts with auth_mode "oauth2" of profile "work"/,
  );
});

test('CFG-3: a profile whose credentials contradict its auth_mode is fatal', () => {
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
        { work: { auth_mode: 'oauth2', bearer_token: 'AAAA' } },
      ),
    /bearer_token requires auth_mode app-only/,
  );
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'bot' },
        { bot: { auth_mode: 'app-only', client_id: 'CID' } },
      ),
    /client_id \/ client_secret require auth_mode oauth2/,
  );
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'bot' },
        { bot: { auth_mode: 'app-only' } },
      ),
    /auth_mode app-only requires bearer_token/,
  );
});

test('CFG-3: selecting a profile from an EMPTY profiles file says "(none)", not an empty list', () => {
  assertFatal(
    () => parseConfig({ X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' }, {}),
    /profile "work" not found in profiles file; available profiles: \(none\)/,
  );
});

// --- CFG-4: empty string is treated as unset -------------------------------------------

test('CFG-4: empty/whitespace values are treated as unset (defaults apply)', () => {
  const cfg = parseConfig({
    X_MCP_POLICY: '',
    X_MCP_BUDGET_MODE: '   ',
    X_MCP_LOG_LEVEL: '',
    X_MCP_POLICY_ALLOW: '',
  });
  assert.equal(cfg.policy.preset, 'read-only');
  assert.equal(cfg.budget.mode, 'warn');
  assert.equal(cfg.logLevel, 'info');
  assert.deepEqual(cfg.policy.allow, []);
});

test('CFG-4: an empty required var errors exactly like a missing one', () => {
  // Empty X_MCP_PROFILE in profile mode == missing → same "required" failure.
  assertFatal(
    () => parseConfig({ X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: '   ' }),
    /X_MCP_PROFILE is required/,
  );
});

// --- CFG-5: fatal contract (typed error, legible, lists valid options) -----------------

test('CFG-5: an invalid enum is fatal and the message lists the valid options', () => {
  assertFatal(() => parseConfig({ X_MCP_AUTH_MODE: 'oauth3' }), /oauth2.*app-only/s);
  assertFatal(() => parseConfig({ X_MCP_LOG_LEVEL: 'verbose' }), /silent.*error.*info.*debug/s);
  assertFatal(() => parseConfig({ X_MCP_BUDGET_MODE: 'soft' }), /warn.*hard/s);
});

test('CFG-5: a repeated availability class is kept once, in the order given', () => {
  const cfg = parseConfig({ X_MCP_AVAILABILITY: 'enterprise,premium-user,enterprise' });
  assert.deepEqual(cfg.availability, ['enterprise', 'premium-user']);
});

test('CFG-5: invalid policy cell / availability / numbers are fatal with valid sets listed', () => {
  assertFatal(
    () => parseConfig({ X_MCP_POLICY_ALLOW: 'read:content,bogus:cell' }),
    /invalid policy cell/i,
  );
  assertFatal(
    () => parseConfig({ X_MCP_POLICY: 'godmode' }),
    /read-only.*engage.*publish.*manage.*full/s,
  );
  assertFatal(() => parseConfig({ X_MCP_AVAILABILITY: 'galaxy' }), /invalid availability class/i);
  assertFatal(() => parseConfig({ X_MCP_CREDIT_BUDGET: '-1' }), /positive USD/i);
  assertFatal(() => parseConfig({ X_MCP_CREDIT_BUDGET: 'free' }), /positive USD/i);
  assertFatal(() => parseConfig({ X_MCP_TIMEOUT_MS: '0' }), /positive integer/i);
  assertFatal(() => parseConfig({ X_MCP_TIMEOUT_MS: '1.5' }), /positive integer/i);
});

// --- Mode / credential conflicts (fatal) -----------------------------------------------

test('mode/credential conflicts are fatal', () => {
  // Bearer token only valid in app-only.
  assertFatal(() => parseConfig({ X_MCP_BEARER_TOKEN: 'AAAA' }), /app-only/);
  // app-only requires a bearer token.
  assertFatal(() => parseConfig({ X_MCP_AUTH_MODE: 'app-only' }), /requires X_MCP_BEARER_TOKEN/);
  // client id/secret require oauth2.
  assertFatal(
    () =>
      parseConfig({ X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'A', X_MCP_CLIENT_ID: 'C' }),
    /X_MCP_CLIENT_ID.*oauth2/s,
  );
  // Keychain + explicit token file are mutually exclusive.
  assertFatal(
    () => parseConfig({ X_MCP_TOKEN_KEYCHAIN: '1', X_MCP_TOKEN_FILE: '~/t.json' }),
    /mutually exclusive/,
  );
});

// --- OAuth 1.0a is gone (decision 0001, T-309) -----------------------------------------

test('T-309: X_MCP_AUTH_MODE=oauth1 is refused like any unknown mode (decision 0001)', () => {
  assertFatal(() => parseConfig({ X_MCP_AUTH_MODE: 'oauth1' }), /oauth2.*app-only/s);
  // The message must not advertise the dropped mode as a valid option: `oauth1` may occur
  // exactly once — as the rejected value, never in the list of accepted modes.
  assert.throws(
    () => parseConfig({ X_MCP_AUTH_MODE: 'oauth1' }),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.equal(err.message.split('oauth1').length - 1, 1);
      return true;
    },
  );
});

test('T-309: the OAuth 1.0a credential quadruple is no longer part of the surface', () => {
  const cfg = parseConfig({
    X_MCP_API_KEY: 'k',
    X_MCP_API_SECRET: 's',
    X_MCP_ACCESS_TOKEN: 'at',
    X_MCP_ACCESS_SECRET: 'as',
  });
  // They parse as *unknown* X_MCP_* vars now: CFG-8 warnings, no credentials, no refusal.
  assert.equal(cfg.authMode, 'oauth2');
  assert.equal(Object.hasOwn(cfg, 'oauth1'), false);
  for (const name of [
    'X_MCP_API_KEY',
    'X_MCP_API_SECRET',
    'X_MCP_ACCESS_TOKEN',
    'X_MCP_ACCESS_SECRET',
  ]) {
    assert.ok(cfg.warnings.some((w) => w.includes(name) && /possible typo/.test(w)));
  }
});

// --- CFG-6: profiles content is re-validated when the file is supplied -----------------

test('CFG-6: a selected profile with an invalid policy is fatal', () => {
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
        { work: { policy: 'read:content,nope:cell' } },
      ),
    /profile "work" has an invalid policy/,
  );
});

test('CFG-6: selecting a profile absent from the file is fatal and lists what is available', () => {
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'missing' },
        { work: {}, home: {} },
      ),
    /profile "missing" not found.*work.*home/s,
  );
});

test('CFG-6: a malformed profiles file (not a map of entries) is fatal', () => {
  assertFatal(
    () => parseConfig({ X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' }, [1, 2, 3]),
    /invalid profiles file/,
  );
});

test('CFG-6: a valid profile policy (preset name) passes re-validation', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
    { work: { auth_mode: 'oauth2', policy: 'publish' } },
  );
  assert.equal(cfg.profile?.name, 'work');
  assert.equal(cfg.policy.preset, 'publish');
});

test('CFG-6: a profile policy given as a cell list becomes allow cells; deny still wins', () => {
  const cfg = parseConfig(
    {
      X_MCP_PROFILES_FILE: '~/p.json',
      X_MCP_PROFILE: 'work',
      X_MCP_POLICY_DENY: 'destructive:content',
    },
    { work: { policy: 'write:content, read:user' } },
  );
  assert.equal(cfg.policy.preset, 'read-only');
  assert.deepEqual(cfg.policy.allow, ['write:content', 'read:user']);
  // A profile never touches DENY — deny > allow > preset stays the operator's (POL-2).
  assert.deepEqual(cfg.policy.deny, ['destructive:content']);
});

test('CFG-6: an env policy overrides the profile policy and the override is warned about', () => {
  const preset = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work', X_MCP_POLICY: 'read-only' },
    { work: { policy: 'full' } },
  );
  assert.equal(preset.policy.preset, 'read-only');
  assert.ok(preset.warnings.some((w) => /X_MCP_POLICY=read-only overrides the policy/.test(w)));

  const cells = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work', X_MCP_POLICY_ALLOW: 'read:user' },
    { work: { policy: 'write:content' } },
  );
  assert.deepEqual(cells.policy.allow, ['read:user']);
  assert.ok(cells.warnings.some((w) => /X_MCP_POLICY_ALLOW overrides the policy cells/.test(w)));
});

test('CFG-6: X_MCP_TOKEN_FILE overrides the profile token_file and warns', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work', X_MCP_TOKEN_FILE: '~/env.json' },
    { work: { auth_mode: 'oauth2', token_file: '~/profile.json' } },
  );
  assert.equal(cfg.tokenFile, path.join(os.homedir(), 'env.json'));
  assert.ok(cfg.warnings.some((w) => /X_MCP_TOKEN_FILE overrides the token_file/.test(w)));
});

test('CFG-6: a profile token_file with X_MCP_TOKEN_KEYCHAIN=1 is fatal', () => {
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work', X_MCP_TOKEN_KEYCHAIN: '1' },
        { work: { token_file: '~/profile.json' } },
      ),
    /token_file is mutually exclusive with X_MCP_TOKEN_KEYCHAIN=1/,
  );
});

test('CFG-6: an unknown auth_mode inside the selected profile is fatal', () => {
  assertFatal(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
        { work: { auth_mode: 'oauth1' } },
      ),
    /profile "work" is invalid.*auth_mode/s,
  );
});

test('CFG-6: a profile entry that is not an object is fatal', () => {
  assertFatal(
    () =>
      parseConfig({ X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' }, { work: 'oauth2' }),
    /invalid profiles file/,
  );
});

test('CFG-6: an unknown key in the selected profile warns but does not refuse', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
    { work: { auth_mode: 'oauth2', clientid: 'CID' } },
  );
  assert.equal(cfg.authMode, 'oauth2');
  assert.ok(
    cfg.warnings.some((w) => /Unknown key "clientid" in profile "work"/.test(w) && /typo/.test(w)),
  );
});

test('CFG-6: a malformed *unselected* profile never blocks startup', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
    { work: { auth_mode: 'oauth2' }, broken: { auth_mode: 'nope', policy: 'godmode' } },
  );
  assert.equal(cfg.profile?.name, 'work');
  assert.equal(cfg.warnings.length, 0);
});

test('CFG-6: empty profile values are treated as unset (CFG-4 parity inside the file)', () => {
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'work' },
    { work: { auth_mode: 'oauth2', client_id: '   ', policy: '' } },
  );
  assert.equal(Object.hasOwn(cfg.oauth2, 'clientId'), false);
  assert.equal(cfg.policy.preset, 'read-only');
});

test('CFG-6: profile secrets never leak into warnings or fatal messages (SEC-T16)', () => {
  const secret = 'SUPER-SECRET-VALUE';
  const cfg = parseConfig(
    { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'bot' },
    { bot: { auth_mode: 'app-only', bearer_token: secret, oops: secret } },
  );
  assert.equal(cfg.bearerToken, secret);
  assert.ok(cfg.warnings.length > 0);
  assert.ok(!cfg.warnings.some((w) => w.includes(secret)));

  assert.throws(
    () =>
      parseConfig(
        { X_MCP_PROFILES_FILE: '~/p.json', X_MCP_PROFILE: 'bot', X_MCP_AUTH_MODE: 'oauth2' },
        { bot: { auth_mode: 'app-only', bearer_token: secret } },
      ),
    (err: unknown) => {
      assert.ok(XError.is(err));
      assert.ok(!err.message.includes(secret));
      return true;
    },
  );
});

// --- CFG-7: base-URL value rules (the config half; proxy-ignore is api/http's) ---------

test('CFG-7: base URL must use https', () => {
  assertFatal(() => parseConfig({ X_MCP_BASE_URL: 'http://api.x.com' }), /must use https/);
});

test('CFG-7: a base URL that does not parse at all is fatal, reported once', () => {
  // Under oauth2 both value rules inspect the URL; the credential-egress check stays quiet
  // on a malformed value so the operator sees exactly one issue, not two for one typo.
  assertFatal(
    () =>
      parseConfig({
        X_MCP_AUTH_MODE: 'oauth2',
        X_MCP_CLIENT_ID: 'CID',
        X_MCP_BASE_URL: 'not-a-url',
      }),
    /X_MCP_BASE_URL must be a valid absolute URL \(got "not-a-url"\)/,
  );
});

test('CFG-7: a non-x.com host is refused unless the insecure flag is set', () => {
  assertFatal(
    () => parseConfig({ X_MCP_BASE_URL: 'https://evil.example.com' }),
    /not \*\.x\.com.*X_MCP_ALLOW_INSECURE_BASE_URL=1/s,
  );
  // With the flag it is allowed — in app-only mode, where no credential can follow it
  // (T10). Both a non-default and an insecure warning surface.
  const cfg = parseConfig({
    X_MCP_BASE_URL: 'https://localhost:8443',
    X_MCP_ALLOW_INSECURE_BASE_URL: '1',
    X_MCP_AUTH_MODE: 'app-only',
    X_MCP_BEARER_TOKEN: 'AAAA',
  });
  assert.equal(cfg.baseUrl, 'https://localhost:8443');
  assert.equal(cfg.allowInsecureBaseUrl, true);
  assert.ok(cfg.warnings.some((w) => /non-default X API base URL/.test(w)));
  assert.ok(cfg.warnings.some((w) => /ALLOW_INSECURE_BASE_URL is enabled/.test(w)));
  // The warning must be honest about the split: requests may leave x.com, credentials may not.
  assert.ok(cfg.warnings.some((w) => /Credentials are NOT.*unauthenticated/s.test(w)));
  // LOG-11 — both are in the subset written at every log level.
  assert.deepEqual(cfg.securityWarnings, cfg.warnings);
});

// --- T10: the credential-egress allowlist is independent of the base URL ---------------

test('T10: oauth2 refuses a non-x.com base URL even with the insecure flag', () => {
  // The confused-deputy vector docs/04 T10 names first: a socially-engineered base URL
  // makes the token endpoint the attacker's, so refreshing would hand over the refresh
  // token. No request-time header check can undo that — the whole session is refused.
  assertFatal(
    () =>
      parseConfig({
        X_MCP_AUTH_MODE: 'oauth2',
        X_MCP_CLIENT_ID: 'cid',
        X_MCP_BASE_URL: 'https://x-api-mirror.evil',
        X_MCP_ALLOW_INSECURE_BASE_URL: '1',
      }),
    /refuses a non-\*\.x\.com base URL.*refresh token would be sent to "x-api-mirror\.evil"/s,
  );
});

test('T10: a profile-selected oauth2 mode is caught too, not just the env one', () => {
  // The mode is only known after profile resolution — a check on the raw env would miss this.
  assertFatal(
    () =>
      parseConfig(
        {
          X_MCP_PROFILES_FILE: '/tmp/profiles.json',
          X_MCP_PROFILE: 'work',
          X_MCP_BASE_URL: 'https://x-api-mirror.evil',
          X_MCP_ALLOW_INSECURE_BASE_URL: '1',
        },
        { work: { auth_mode: 'oauth2', client_id: 'cid' } },
      ),
    /refuses a non-\*\.x\.com base URL/,
  );
});

test('CFG-7: an *.x.com host is accepted without the flag', () => {
  const cfg = parseConfig({ X_MCP_BASE_URL: 'https://api.sandbox.x.com' });
  assert.equal(cfg.baseUrl, 'https://api.sandbox.x.com');
  assert.ok(cfg.warnings.some((w) => /non-default X API base URL/.test(w)));
});

// --- CFG-7/AUTH-14: Node's own env proxying ---------------------------------------------

const PROXY_WARNING = /Node env proxying is enabled.*HTTPS_PROXY is set.*X_MCP_ALLOW_PROXY=1/s;

test('CFG-7/AUTH-14: a proxy var alone is silent — fetch ignores it unless Node env proxying is on', () => {
  const cfg = parseConfig({ HTTPS_PROXY: 'http://proxy.corp:3128' });
  assert.equal(cfg.envProxy, undefined);
  assert.ok(!cfg.warnings.some((w) => /proxy/i.test(w)));
});

test('CFG-7/AUTH-14: NODE_USE_ENV_PROXY=1 plus a proxy var warns once and still starts', () => {
  const cfg = parseConfig({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:3128' });
  assert.deepEqual(cfg.envProxy, { variable: 'HTTPS_PROXY', allowed: false });
  assert.equal(cfg.warnings.filter((w) => PROXY_WARNING.test(w)).length, 1);
  // One stderr line, and the proxy URL (which may carry credentials) is never echoed.
  assert.ok(cfg.warnings.every((w) => !w.includes('\n') && !w.includes('proxy.corp')));
});

test('CFG-7/AUTH-14: --use-env-proxy in NODE_OPTIONS or execArgv enables the check', () => {
  const env = { NODE_OPTIONS: '--max-old-space-size=512 --use-env-proxy', HTTPS_PROXY: 'http://p' };
  assert.ok(parseConfig(env).warnings.some((w) => PROXY_WARNING.test(w)));
  const viaArgv = parseConfig({ HTTPS_PROXY: 'http://p' }, undefined, {
    execArgv: ['--use-env-proxy'],
  });
  assert.ok(viaArgv.warnings.some((w) => PROXY_WARNING.test(w)));
});

test('CFG-7/AUTH-14: X_MCP_ALLOW_PROXY=1 silences the warning but keeps the fact on Config', () => {
  const cfg = parseConfig({
    NODE_USE_ENV_PROXY: '1',
    https_proxy: 'http://p',
    X_MCP_ALLOW_PROXY: '1',
  });
  assert.deepEqual(cfg.envProxy, { variable: 'https_proxy', allowed: true });
  assert.ok(!cfg.warnings.some((w) => /proxy/i.test(w)));
  assertFatal(() => parseConfig({ X_MCP_ALLOW_PROXY: 'yes' }), /X_MCP_ALLOW_PROXY/);
});

test('CFG-7/AUTH-14: envProxyInUse — last flag wins, command line after NODE_OPTIONS, blank vars unset', () => {
  // Enabled, but no proxy variable (blank counts as unset, CFG-4) → nothing to route through.
  assert.equal(envProxyInUse({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: '  ' }), null);
  assert.equal(envProxyInUse({ NODE_USE_ENV_PROXY: '0', HTTP_PROXY: 'http://p' }), null);
  assert.equal(envProxyInUse({ NODE_USE_ENV_PROXY: '1', http_proxy: 'http://p' }), 'http_proxy');
  // A later --no-use-env-proxy switches it back off, in NODE_OPTIONS or on the command line.
  assert.equal(
    envProxyInUse({ NODE_OPTIONS: '--use-env-proxy --no-use-env-proxy', HTTP_PROXY: 'http://p' }),
    null,
  );
  assert.equal(
    envProxyInUse({ NODE_OPTIONS: '--use-env-proxy', HTTP_PROXY: 'http://p' }, [
      '--no-use-env-proxy',
    ]),
    null,
  );
  assert.equal(
    envProxyInUse({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://p' }, ['--no-use-env-proxy']),
    null,
  );
  // HTTPS_PROXY is reported first: the API is https-only.
  assert.equal(
    envProxyInUse({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'a', HTTPS_PROXY: 'b' }),
    'HTTPS_PROXY',
  );
});

// --- AUTH-14: NO_PROXY/no_proxy exemption for the credential-bearing hosts --------------

test('AUTH-14: NO_PROXY exempting both api.x.com and upload.x.com suppresses the warning', () => {
  const cfg = parseConfig({
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: 'http://proxy.corp:3128',
    NO_PROXY: 'api.x.com,upload.x.com',
  });
  assert.deepEqual(cfg.envProxy, {
    variable: 'HTTPS_PROXY',
    allowed: false,
    noProxyExempt: true,
  });
  assert.ok(!cfg.warnings.some((w) => /proxy/i.test(w)));
});

test('AUTH-14: NO_PROXY exempting only one of the two credential hosts still warns', () => {
  const cfg = parseConfig({
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: 'http://proxy.corp:3128',
    NO_PROXY: 'api.x.com',
  });
  assert.deepEqual(cfg.envProxy, { variable: 'HTTPS_PROXY', allowed: false });
  assert.equal(cfg.warnings.filter((w) => PROXY_WARNING.test(w)).length, 1);
});

test('AUTH-14: lowercase no_proxy is honored, and NO_PROXY=* exempts everything', () => {
  const viaLowercase = parseConfig({
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: 'http://proxy.corp:3128',
    no_proxy: '.x.com',
  });
  assert.equal(viaLowercase.envProxy?.noProxyExempt, true);
  const viaWildcard = parseConfig({
    NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: 'http://proxy.corp:3128',
    NO_PROXY: '*',
  });
  assert.equal(viaWildcard.envProxy?.noProxyExempt, true);
});

test('AUTH-14: noProxyExemptsCredentialHosts — exact host, domain suffix, unrelated hosts, blanks', () => {
  assert.equal(noProxyExemptsCredentialHosts({}), false);
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: '   ' }), false);
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: 'example.com' }), false);
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: 'api.x.com' }), false); // only one host
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: ' api.x.com , upload.x.com ' }), true);
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: 'x.com' }), true); // bare domain suffix
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: '.x.com' }), true); // leading-dot suffix
  // Clients disagree on which casing wins, so both set casings must exempt the hosts.
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: 'example.com', no_proxy: '*' }), false);
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: '*', no_proxy: 'example.com' }), false);
  assert.equal(noProxyExemptsCredentialHosts({ NO_PROXY: '*', no_proxy: '.x.com' }), true);
});

// --- CFG-8: unknown X_MCP_* vars warn (never fatal) ------------------------------------

test('CFG-8: an unknown X_MCP_* var produces a warning but does not refuse startup', () => {
  const cfg = parseConfig({ X_MCP_POLCY: 'engage', X_MCP_TYPO_HERE: 'x' });
  // The real policy default still applies (the typo was ignored).
  assert.equal(cfg.policy.preset, 'read-only');
  assert.ok(cfg.warnings.some((w) => /X_MCP_POLCY/.test(w) && /possible typo/.test(w)));
  assert.ok(cfg.warnings.some((w) => /X_MCP_TYPO_HERE/.test(w)));
});

test('CFG-8: known vars and empty unknowns do not warn', () => {
  const cfg = parseConfig({ X_MCP_POLICY: 'engage', X_MCP_MYSTERY: '' });
  assert.equal(cfg.warnings.length, 0);
});

test('a profile named without a profiles file is ignored with a warning (not fatal)', () => {
  const cfg = parseConfig({ X_MCP_PROFILE: 'work' });
  assert.equal(Object.hasOwn(cfg, 'profile'), false);
  assert.ok(
    cfg.warnings.some((w) => /X_MCP_PROFILE is set but X_MCP_PROFILES_FILE is not/.test(w)),
  );
});

// --- Q15: persisted spend ledger (docs/07 §21 LEDGER-1/10) -----------------------------

test('LEDGER-1: the ledger is off unless one of its three variables is set', () => {
  const cfg = parseConfig({});
  assert.equal(Object.hasOwn(cfg.budget, 'ledgerFile'), false);
  assert.equal(Object.hasOwn(cfg.budget, 'dailyUsd'), false);
  assert.equal(Object.hasOwn(cfg.budget, 'monthlyUsd'), false);
  // MCPB hosts pass every unset option as "" — that must not turn the ledger on.
  const blank = parseConfig({
    X_MCP_DAILY_BUDGET: '',
    X_MCP_MONTHLY_BUDGET: '  ',
    X_MCP_SPEND_LEDGER_FILE: '',
  });
  assert.equal(Object.hasOwn(blank.budget, 'ledgerFile'), false);
});

test('LEDGER-1: a cap alone turns the ledger on at the default path in the x-mcp config dir', () => {
  if (process.platform === 'win32') {
    const cfg = parseConfig({
      APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
      X_MCP_DAILY_BUDGET: '2',
    });
    assert.equal(
      cfg.budget.ledgerFile,
      path.join('C:\\Users\\me\\AppData\\Roaming', 'x-mcp', 'spend-ledger.jsonl'),
    );
  } else {
    const cfg = parseConfig({ XDG_CONFIG_HOME: '/xdg/config', X_MCP_MONTHLY_BUDGET: '20' });
    assert.equal(cfg.budget.ledgerFile, path.join('/xdg/config', 'x-mcp', 'spend-ledger.jsonl'));
    assert.equal(cfg.budget.monthlyUsd, 20);
    assert.equal(Object.hasOwn(cfg.budget, 'dailyUsd'), false);
  }
});

test('LEDGER-1: X_MCP_SPEND_LEDGER_FILE alone turns the ledger on, uncapped, with ~ expanded', () => {
  const cfg = parseConfig({
    X_MCP_SPEND_LEDGER_FILE: '~/x/ledger.jsonl',
    X_MCP_BUDGET_MODE: 'hard',
  });
  assert.equal(cfg.budget.ledgerFile, path.join(os.homedir(), 'x/ledger.jsonl'));
  assert.equal(cfg.budget.mode, 'hard');
  assert.equal(Object.hasOwn(cfg.budget, 'dailyUsd'), false);
  assert.ok(Object.isFrozen(cfg.budget));
});

test('LEDGER-10: the caps are positive USD amounts; bad values are fatal and named', () => {
  const cfg = parseConfig({ X_MCP_DAILY_BUDGET: ' 1.5 ', X_MCP_MONTHLY_BUDGET: '30' });
  assert.equal(cfg.budget.dailyUsd, 1.5);
  assert.equal(cfg.budget.monthlyUsd, 30);
  assertFatal(
    () => parseConfig({ X_MCP_DAILY_BUDGET: '0' }),
    /X_MCP_DAILY_BUDGET must be a positive USD/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_MONTHLY_BUDGET: 'lots' }),
    /X_MCP_MONTHLY_BUDGET must be a positive USD/,
  );
});

test('LEDGER-10: a daily cap above the monthly one is accepted with a warning', () => {
  const cfg = parseConfig({ X_MCP_DAILY_BUDGET: '50', X_MCP_MONTHLY_BUDGET: '10' });
  assert.ok(
    cfg.warnings.some((w) => /X_MCP_DAILY_BUDGET is larger than X_MCP_MONTHLY_BUDGET/.test(w)),
  );
  const fine = parseConfig({ X_MCP_DAILY_BUDGET: '1', X_MCP_MONTHLY_BUDGET: '10' });
  assert.ok(!fine.warnings.some((w) => /X_MCP_DAILY_BUDGET/.test(w)));
});

test('COST-8: hard mode without any cap warns that nothing is limited; one cap silences it', () => {
  const nothing = /X_MCP_BUDGET_MODE=hard has nothing to enforce/;
  const warned = (env: Record<string, string>): boolean =>
    parseConfig(env).warnings.some((w) => nothing.test(w));
  assert.ok(warned({ X_MCP_BUDGET_MODE: 'hard' }));
  assert.ok(warned({ X_MCP_BUDGET_MODE: 'hard', X_MCP_CREDIT_BUDGET: '' }));
  for (const cap of ['X_MCP_CREDIT_BUDGET', 'X_MCP_DAILY_BUDGET', 'X_MCP_MONTHLY_BUDGET']) {
    assert.ok(!warned({ X_MCP_BUDGET_MODE: 'hard', [cap]: '1' }), cap);
  }
  assert.ok(!warned({}), 'warn mode promises no refusal');
});

test('COST-13: X_MCP_MAX_CALL_COST is optional, trimmed and must be a positive USD amount', () => {
  assert.equal(Object.hasOwn(parseConfig({}).budget, 'maxCallUsd'), false);
  assert.deepEqual(parseConfig({ X_MCP_MAX_CALL_COST: '  ' }).budget, parseConfig({}).budget);
  const cfg = parseConfig({ X_MCP_MAX_CALL_COST: ' 0.25 ' });
  assert.equal(cfg.budget.maxCallUsd, 0.25);
  assert.equal(Object.hasOwn(cfg.budget, 'ledgerFile'), false, 'the ceiling needs no ledger');
  assert.deepEqual(cfg.warnings, parseConfig({}).warnings, 'a known variable, no new warning');
  for (const bad of ['0', '-1', 'lots', '$5', 'Infinity']) {
    assertFatal(
      () => parseConfig({ X_MCP_MAX_CALL_COST: bad }),
      /X_MCP_MAX_CALL_COST must be a positive USD/,
    );
  }
});

test('COST-13: the ceiling is not a cap on spend, so COST-8 still warns', () => {
  const cfg = parseConfig({ X_MCP_BUDGET_MODE: 'hard', X_MCP_MAX_CALL_COST: '1' });
  assert.ok(cfg.warnings.some((w) => /X_MCP_BUDGET_MODE=hard has nothing to enforce/.test(w)));
});

test('LEDGER-10: the three ledger variables are known (no CFG-8 unknown-variable warning)', () => {
  const cfg = parseConfig({
    X_MCP_DAILY_BUDGET: '1',
    X_MCP_MONTHLY_BUDGET: '10',
    X_MCP_SPEND_LEDGER_FILE: '/tmp/l.jsonl',
  });
  assert.ok(!cfg.warnings.some((w) => /unknown/i.test(w)));
});

// --- Q16: write audit (docs/07 §22 AUDIT-1) ------------------------------------------

test('AUDIT-1: the write audit is off by default and for an empty value', () => {
  assert.equal(Object.hasOwn(parseConfig({}), 'auditFile'), false);
  assert.equal(Object.hasOwn(parseConfig({ X_MCP_AUDIT_FILE: '  ' }), 'auditFile'), false);
});

test('AUDIT-1: X_MCP_AUDIT_FILE turns the audit on with ~ expanded and is a known variable', () => {
  const cfg = parseConfig({ X_MCP_AUDIT_FILE: '~/x/audit.jsonl' });
  assert.equal(cfg.auditFile, path.join(os.homedir(), 'x/audit.jsonl'));
  assert.ok(!cfg.warnings.some((w) => /unknown/i.test(w)));
});

// --- Q19: persisted write-rate guard (docs/07 §23 WRATE-1/8) ---------------------------

test('WRATE-1: the write-rate guard is off unless one of its two variables is set', () => {
  assert.equal(Object.hasOwn(parseConfig({}), 'writeLimits'), false);
  // MCPB hosts pass every unset option as "" — that must not turn the guard on.
  const blank = parseConfig({ X_MCP_WRITE_LIMITS: ' ', X_MCP_WRITE_COUNTER_FILE: '' });
  assert.equal(Object.hasOwn(blank, 'writeLimits'), false);
});

test('WRATE-1: limits alone turn the guard on at the default path in the x-mcp config dir', () => {
  const env =
    process.platform === 'win32'
      ? { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }
      : { XDG_CONFIG_HOME: '/xdg/config' };
  const base = process.platform === 'win32' ? 'C:\\Users\\me\\AppData\\Roaming' : '/xdg/config';
  const cfg = parseConfig({ ...env, X_MCP_WRITE_LIMITS: ' total=20/h, write:dm=5/d ' });
  assert.deepEqual(cfg.writeLimits, {
    file: path.join(base, 'x-mcp', 'write-counter.jsonl'),
    limits: [
      { scope: 'total', window: 'hour', max: 20 },
      { scope: 'write:dm', window: 'day', max: 5 },
    ],
  });
  assert.ok(!cfg.warnings.some((w) => /unknown/i.test(w)));
});

test('WRATE-1: X_MCP_WRITE_COUNTER_FILE alone turns on a count-only guard, ~ expanded', () => {
  const cfg = parseConfig({ X_MCP_WRITE_COUNTER_FILE: '~/x/writes.jsonl' });
  assert.deepEqual(cfg.writeLimits, {
    file: path.join(os.homedir(), 'x/writes.jsonl'),
    limits: [],
  });
});

test('WRATE-1: a malformed X_MCP_WRITE_LIMITS is fatal and names the variable and entry', () => {
  assertFatal(
    () => parseConfig({ X_MCP_WRITE_LIMITS: 'total=20' }),
    /X_MCP_WRITE_LIMITS entry "total=20" is not <scope>=<n>\/h/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_WRITE_LIMITS: 'read:dm=5/h' }),
    /X_MCP_WRITE_LIMITS scope "read:dm" is not "total" or a write cell/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_WRITE_LIMITS: 'total=0/d' }),
    /X_MCP_WRITE_LIMITS entry "total=0\/d" must allow a positive whole number/,
  );
});

test('WRATE-8: a cap that can never bind is accepted with a warning', () => {
  const cfg = parseConfig({ X_MCP_WRITE_LIMITS: 'total=5/h,write:dm=9/h' });
  assert.ok(
    cfg.warnings.some((w) =>
      /X_MCP_WRITE_LIMITS: write:dm=9 per hour can never bind before total=5 per hour/.test(w),
    ),
  );
  const fine = parseConfig({ X_MCP_WRITE_LIMITS: 'total=5/h,total=40/d,write:dm=2/h' });
  assert.ok(!fine.warnings.some((w) => /X_MCP_WRITE_LIMITS/.test(w)));
});

// --- Q18: human confirmation of writes (docs/07 §24 CONFIRM-1) --------------------------

test('CONFIRM-1: confirmation is off by default and for an empty value (MCPB passes "")', () => {
  assert.equal(Object.hasOwn(parseConfig({}), 'confirmWrites'), false);
  const blank = parseConfig({ X_MCP_CONFIRM_WRITES: ' ', X_MCP_CONFIRM_FALLBACK: '' });
  assert.equal(Object.hasOwn(blank, 'confirmWrites'), false);
  assert.ok(!blank.warnings.some((w) => /CONFIRM/.test(w)));
});

test('CONFIRM-1: cells or "all" turn it on; the fallback defaults to refuse; both are known', () => {
  const cells = parseConfig({ X_MCP_CONFIRM_WRITES: ' write:dm, destructive:content,write:dm ' });
  assert.deepEqual(cells.confirmWrites, {
    cells: ['write:dm', 'destructive:content'],
    fallback: 'refuse',
  });
  assert.ok(!cells.warnings.some((w) => /unknown/i.test(w)));
  const all = parseConfig({ X_MCP_CONFIRM_WRITES: 'all', X_MCP_CONFIRM_FALLBACK: ' proceed ' });
  assert.equal(all.confirmWrites?.fallback, 'proceed');
  assert.ok((all.confirmWrites?.cells.length ?? 0) > 2);
  assert.ok(all.confirmWrites?.cells.every((c) => !c.startsWith('read:')));
});

test('CONFIRM-11: "after-read" is kept as its own switch; together with "all" it is fatal', () => {
  assert.deepEqual(parseConfig({ X_MCP_CONFIRM_WRITES: 'after-read' }).confirmWrites, {
    cells: [],
    afterRead: true,
    fallback: 'refuse',
  });
  const mixed = parseConfig({
    X_MCP_CONFIRM_WRITES: 'write:dm,after-read',
    X_MCP_CONFIRM_FALLBACK: 'proceed',
  });
  assert.deepEqual(mixed.confirmWrites, {
    cells: ['write:dm'],
    afterRead: true,
    fallback: 'proceed',
  });
  assertFatal(
    () => parseConfig({ X_MCP_CONFIRM_WRITES: 'all,after-read' }),
    /X_MCP_CONFIRM_WRITES is "all" or a list of write cells, not both/,
  );
});

test('CONFIRM-1: a malformed value is fatal and names the variable', () => {
  assertFatal(
    () => parseConfig({ X_MCP_CONFIRM_WRITES: 'read:dm' }),
    /X_MCP_CONFIRM_WRITES entry "read:dm" is not "all" or a write cell/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_CONFIRM_WRITES: 'all,write:dm' }),
    /X_MCP_CONFIRM_WRITES is "all" or a list of write cells, not both/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_CONFIRM_WRITES: ',' }),
    /X_MCP_CONFIRM_WRITES has no entries/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_CONFIRM_WRITES: 'all', X_MCP_CONFIRM_FALLBACK: 'ask' }),
    /X_MCP_CONFIRM_FALLBACK/,
  );
});

test('CONFIRM-1: a fallback without X_MCP_CONFIRM_WRITES is ignored with a warning', () => {
  const cfg = parseConfig({ X_MCP_CONFIRM_FALLBACK: 'proceed' });
  assert.equal(Object.hasOwn(cfg, 'confirmWrites'), false);
  assert.ok(
    cfg.warnings.some((w) =>
      /X_MCP_CONFIRM_FALLBACK is set but X_MCP_CONFIRM_WRITES is not/.test(w),
    ),
  );
});

// --- Q65: URL posts (docs/07 §38 URLP-1) ------------------------------------------------

test('URLP-1: allow is the default, refuse turns the rule on, anything else is fatal', () => {
  for (const env of [{}, { X_MCP_URL_POSTS: ' ' }, { X_MCP_URL_POSTS: 'allow' }]) {
    assert.deepEqual(parseConfig(env), parseConfig({}));
    assert.equal(parseConfig(env).urlPosts, 'allow');
  }
  const cfg = parseConfig({ X_MCP_URL_POSTS: ' refuse ' });
  assert.equal(cfg.urlPosts, 'refuse');
  assert.deepEqual(cfg.warnings, []);
  for (const value of ['confirm', 'REFUSE', '1']) {
    assertFatal(
      () => parseConfig({ X_MCP_URL_POSTS: value }),
      /X_MCP_URL_POSTS: Invalid option: expected one of "allow"\|"refuse"/,
    );
  }
});

// --- Q76: Claude Code approval hint (docs/07 §42 HINT-1) ---------------------------------

test('HINT-1: X_MCP_REQUIRE_APPROVAL is off when blank, takes all or write cells, else is fatal', () => {
  for (const env of [{}, { X_MCP_REQUIRE_APPROVAL: '' }, { X_MCP_REQUIRE_APPROVAL: ' ' }]) {
    assert.equal(Object.hasOwn(parseConfig(env), 'requireApproval'), false);
  }
  const cells = parseConfig({ X_MCP_REQUIRE_APPROVAL: ' write:dm, destructive:content,write:dm ' });
  assert.deepEqual(cells.requireApproval, ['write:dm', 'destructive:content']);
  assert.deepEqual(cells.warnings, []);
  const all = parseConfig({ X_MCP_REQUIRE_APPROVAL: 'all' });
  assert.ok((all.requireApproval?.length ?? 0) > 2);
  assert.ok(all.requireApproval?.every((c) => !c.startsWith('read:')));
  assertFatal(
    () => parseConfig({ X_MCP_REQUIRE_APPROVAL: ',' }),
    /X_MCP_REQUIRE_APPROVAL has no entries/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_REQUIRE_APPROVAL: 'all,write:dm' }),
    /X_MCP_REQUIRE_APPROVAL is "all" or a list of write cells, not both/,
  );
  for (const value of ['read:dm', 'write:everything', 'after-read']) {
    assertFatal(
      () => parseConfig({ X_MCP_REQUIRE_APPROVAL: value }),
      new RegExp(`X_MCP_REQUIRE_APPROVAL entry "${value}" is not "all" or a write cell`),
    );
  }
});

// --- Coverage-audit gaps (2026-12-22): LEDGER-10 ---------------------------------------

test('LEDGER-10: a negative daily or monthly cap is a fatal error naming the variable', () => {
  assertFatal(
    () => parseConfig({ X_MCP_DAILY_BUDGET: '-1' }),
    /X_MCP_DAILY_BUDGET must be a positive USD/,
  );
  assertFatal(
    () => parseConfig({ X_MCP_MONTHLY_BUDGET: ' -0.5 ' }),
    /X_MCP_MONTHLY_BUDGET must be a positive USD/,
  );
});

test('LEDGER-10: profiles share the default ledger file unless each sets its own', () => {
  const configHome = path.join(os.tmpdir(), 'x-mcp-ledger-profiles');
  const profiles = {
    work: { auth_mode: 'oauth2', client_id: 'client-work', token_file: '~/work-tokens.json' },
    bot: { auth_mode: 'app-only', bearer_token: 'bearer-placeholder' },
  };
  const base = {
    XDG_CONFIG_HOME: configHome,
    APPDATA: configHome,
    X_MCP_PROFILES_FILE: '~/profiles.json',
    X_MCP_DAILY_BUDGET: '2',
  };
  const work = parseConfig({ ...base, X_MCP_PROFILE: 'work' }, profiles);
  const bot = parseConfig({ ...base, X_MCP_PROFILE: 'bot' }, profiles);
  const shared = path.join(configHome, 'x-mcp', 'spend-ledger.jsonl');
  assert.equal(work.budget.ledgerFile, shared);
  assert.equal(bot.budget.ledgerFile, shared);
  // A profile process that sets its own file keeps its own ledger.
  const own = parseConfig(
    { ...base, X_MCP_PROFILE: 'bot', X_MCP_SPEND_LEDGER_FILE: '/srv/bot-ledger.jsonl' },
    profiles,
  );
  assert.equal(own.budget.ledgerFile, '/srv/bot-ledger.jsonl');
});

// --- Q23: in-session sign-in (docs/07 §27 SIGNIN-1) ---------------------------------------

test('SIGNIN-1: X_MCP_SIGN_IN is off by default and for an empty value, and on only for 1', () => {
  const oauth2 = { X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' };
  assert.equal(Object.hasOwn(parseConfig(oauth2), 'signIn'), false);
  assert.equal(Object.hasOwn(parseConfig({ ...oauth2, X_MCP_SIGN_IN: ' ' }), 'signIn'), false);
  assert.equal(Object.hasOwn(parseConfig({ ...oauth2, X_MCP_SIGN_IN: '0' }), 'signIn'), false);
  const on = parseConfig({ ...oauth2, X_MCP_SIGN_IN: ' 1 ' });
  assert.equal(on.signIn, true);
  assert.ok(!on.warnings.some((w) => /SIGN_IN|unknown/i.test(w)));
  assertFatal(() => parseConfig({ ...oauth2, X_MCP_SIGN_IN: 'maybe' }), /X_MCP_SIGN_IN/);
});

test('SIGNIN-1: outside oauth2 mode X_MCP_SIGN_IN is ignored with a warning', () => {
  const cfg = parseConfig({
    X_MCP_AUTH_MODE: 'app-only',
    X_MCP_BEARER_TOKEN: 'app-bearer',
    X_MCP_SIGN_IN: '1',
  });
  assert.equal(Object.hasOwn(cfg, 'signIn'), false);
  assert.ok(cfg.warnings.some((w) => /X_MCP_SIGN_IN=1 needs X_MCP_AUTH_MODE=oauth2/.test(w)));
});

// --- Q61: account pin (docs/07 PIN-*) -----------------------------------------------------

test('PIN-4: X_MCP_EXPECT_USER accepts an account id or an @handle and nothing else', () => {
  const oauth2 = { X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' };
  assert.equal(Object.hasOwn(parseConfig(oauth2), 'expectUser'), false);
  assert.equal(
    Object.hasOwn(parseConfig({ ...oauth2, X_MCP_EXPECT_USER: ' ' }), 'expectUser'),
    false,
  );
  const id = parseConfig({ ...oauth2, X_MCP_EXPECT_USER: ' 42 ' });
  assert.deepEqual(id.expectUser, { kind: 'id', id: '42' });
  assert.ok(!id.warnings.some((w) => /EXPECT_USER|unknown/i.test(w)));
  assert.deepEqual(parseConfig({ ...oauth2, X_MCP_EXPECT_USER: '@Some_User' }).expectUser, {
    kind: 'handle',
    handle: 'Some_User',
  });
  // Digits with an @ are a handle: X allows an all-digit one.
  assert.deepEqual(parseConfig({ ...oauth2, X_MCP_EXPECT_USER: '@42' }).expectUser, {
    kind: 'handle',
    handle: '42',
  });
  for (const bad of ['some_user', '@', '@@a', '@sixteen_letters_', '4 2', '-1', '1'.repeat(21)]) {
    assertFatal(
      () => parseConfig({ ...oauth2, X_MCP_EXPECT_USER: bad }),
      /X_MCP_EXPECT_USER must be a numeric account id .* or an @handle/,
    );
  }
});

test('PIN-4: in app-only mode the pin is refused at startup, not ignored', () => {
  assertFatal(
    () =>
      parseConfig({
        X_MCP_AUTH_MODE: 'app-only',
        X_MCP_BEARER_TOKEN: 'app-bearer',
        X_MCP_EXPECT_USER: '42',
      }),
    /X_MCP_EXPECT_USER needs X_MCP_AUTH_MODE=oauth2/,
  );
});

// --- Q66: DM recipient allowlist (docs/07 DMALLOW-*) ----------------------------------------

test('DMALLOW-1: X_MCP_DM_ALLOW is off when blank and stops the start when malformed', () => {
  const oauth2 = { X_MCP_AUTH_MODE: 'oauth2', X_MCP_CLIENT_ID: 'client-1' };
  for (const env of [
    oauth2,
    { ...oauth2, X_MCP_DM_ALLOW: '' },
    { ...oauth2, X_MCP_DM_ALLOW: ' ' },
  ]) {
    assert.equal(Object.hasOwn(parseConfig(env), 'dmAllow'), false);
  }
  const on = parseConfig({ ...oauth2, X_MCP_DM_ALLOW: '42,@Some_User' });
  assert.deepEqual([...(on.dmAllow?.ids ?? [])], ['42']);
  assert.deepEqual([...(on.dmAllow?.handles ?? [])], ['some_user']);
  assert.ok(!on.warnings.some((w) => /DM_ALLOW|unknown/i.test(w)));
  assertFatal(
    () => parseConfig({ ...oauth2, X_MCP_DM_ALLOW: ',' }),
    /X_MCP_DM_ALLOW has no entries/,
  );
  assertFatal(
    () => parseConfig({ ...oauth2, X_MCP_DM_ALLOW: '42,some_user' }),
    /X_MCP_DM_ALLOW entry 2 is not a numeric account id/,
  );
});

test('SCAN-2: X_MCP_BLOCK_PATTERNS is parsed at startup; unset or blank, the field is absent', () => {
  const app = { X_MCP_AUTH_MODE: 'app-only', X_MCP_BEARER_TOKEN: 'app-bearer' };
  assert.equal(Object.hasOwn(parseConfig(app), 'blockPatterns'), false);
  assert.equal(
    Object.hasOwn(parseConfig({ ...app, X_MCP_BLOCK_PATTERNS: ' ' }), 'blockPatterns'),
    false,
  );
  const cfg = parseConfig({ ...app, X_MCP_BLOCK_PATTERNS: '@builtin,internal' });
  assert.deepEqual(cfg.blockPatterns, {
    builtin: true,
    patterns: [{ entry: 2, text: 'internal' }],
  });
  assert.ok(!cfg.warnings.some((w) => /BLOCK_PATTERNS|unknown/i.test(w)));
  assertFatal(
    () => parseConfig({ ...app, X_MCP_BLOCK_PATTERNS: 'internal,' }),
    /X_MCP_BLOCK_PATTERNS entry 2 is empty/,
  );
});

test('PIN-6: with the pin, X_MCP_SIGN_IN=1 is ignored with a warning', () => {
  const cfg = parseConfig({
    X_MCP_AUTH_MODE: 'oauth2',
    X_MCP_CLIENT_ID: 'client-1',
    X_MCP_SIGN_IN: '1',
    X_MCP_EXPECT_USER: '42',
  });
  assert.equal(Object.hasOwn(cfg, 'signIn'), false);
  assert.ok(cfg.warnings.some((w) => /X_MCP_SIGN_IN=1 is ignored while X_MCP_EXPECT_USER/.test(w)));
});

test('PAUSE-1: the pause flag sits in the directory of the spend ledger, set or not', () => {
  const env = { XDG_CONFIG_HOME: path.resolve('/xdg'), APPDATA: path.resolve('/xdg') };
  const usual = path.join(path.resolve('/xdg'), 'x-mcp', 'paused.json');
  assert.equal(parseConfig(env).pauseFile, usual, 'no ledger, same directory');
  assert.equal(parseConfig({ ...env, X_MCP_DAILY_BUDGET: '2' }).pauseFile, usual);
  const moved = { ...env, X_MCP_SPEND_LEDGER_FILE: '~/x/ledger.jsonl' };
  assert.equal(parseConfig(moved).pauseFile, path.join(os.homedir(), 'x/paused.json'));
  assert.equal(pauseFilePath(moved), parseConfig(moved).pauseFile, 'the CLI and the server agree');
});

test('DEMO-1: demo mode is on only for a true X_MCP_DEMO and announces itself', () => {
  for (const env of [{}, { X_MCP_DEMO: ' ' }, { X_MCP_DEMO: '0' }]) {
    const off = parseConfig(env);
    assert.equal(Object.hasOwn(off, 'demo'), false);
    assert.ok(!off.warnings.includes(DEMO_NOTICE));
  }
  const on = parseConfig({ X_MCP_DEMO: ' 1 ' });
  assert.equal(on.demo, true);
  assert.equal(on.securityWarnings.filter((w) => w === DEMO_NOTICE).length, 1);
  assert.equal(on.warnings.filter((w) => w === DEMO_NOTICE).length, 1);
  assertFatal(() => parseConfig({ X_MCP_DEMO: 'maybe' }), /X_MCP_DEMO/);
});

test('DEMO-2: a demo configuration carries no credential, whatever the environment sets', () => {
  const secrets = {
    X_MCP_CLIENT_ID: 'marker-client',
    X_MCP_CLIENT_SECRET: 'marker-secret',
    X_MCP_TOKEN_FILE: '/marker/token.json',
    X_MCP_AUDIT_FILE: '/marker/audit.jsonl',
    X_MCP_SIGN_IN: '1',
    X_MCP_EXPECT_USER: '@marker_user',
  };
  const cfg = parseConfig({ ...secrets, X_MCP_AUTH_MODE: 'oauth2', X_MCP_DEMO: '1' });
  assert.doesNotMatch(JSON.stringify(cfg), /marker/);
  assert.equal(
    parseConfig({ X_MCP_CLIENT_ID: 'c', X_MCP_TOKEN_KEYCHAIN: '1', X_MCP_DEMO: '1' }).tokenKeychain,
    false,
  );
  assert.equal(Object.hasOwn(cfg, 'signIn'), false);
  assert.equal(Object.hasOwn(cfg, 'expectUser'), false);

  const appOnly = { X_MCP_AUTH_MODE: 'app-only', X_MCP_DEMO: '1' };
  assert.equal(parseConfig(appOnly).demo, true, 'no bearer token is needed');
  const bearer = parseConfig({ ...appOnly, X_MCP_BEARER_TOKEN: 'marker-bearer' });
  assert.doesNotMatch(JSON.stringify(bearer), /marker/);
});
