#!/usr/bin/env node
// Composition root (T-130; docs/02 §5). The ONLY place that touches process.env, argv,
// stdio, and signals. Flow: route the subcommand (cli/dispatch) → read the optional
// profiles file + validate the environment (core/config) → compose the object graph
// (mcp/compose) → serve MCP over stdio. Startup failure prints a single
// `x-mcp-ai: fatal: <reason>` line to STDERR and exits non-zero (CFG-5); stdout carries
// nothing but JSON-RPC frames (MCP-1). Every other stderr line goes through the core/log
// layer (docs/04 §6), gated by X_MCP_LOG_LEVEL.

import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fsp, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { tokenFileStartupWarnings } from './api/oauth2/filestore.js';
import { createConfiguredTokenStore } from './api/oauth2/store.js';
import {
  createAuthorizeCli,
  createAccountLookup,
  createFetchTokenExchangeHttp,
  createNodeLoopbackListen,
  createStdinReadLine,
  createSystemBrowserOpener,
  scopesForPolicy,
} from './cli/authorize.js';
import { createCallCli } from './cli/call.js';
import { createDoctorCli } from './cli/doctor.js';
import type { DoctorStat } from './cli/doctor.js';
import { parseSubcommand } from './cli/dispatch.js';
import type { Subcommand } from './cli/dispatch.js';
import { createInitCli } from './cli/init.js';
import { createPauseCli, createResumeCli } from './cli/pause.js';
import type { PauseDeps } from './cli/pause.js';
import { REVOKE_ENDPOINT_PATH, createRevokeCli } from './cli/revoke.js';
import { createSpendCli } from './cli/spend.js';
import { pauseFlagReader, removePauseFlag, writePauseFlag } from './api/pauseflag.js';
import { createFileLedgerStore } from './api/spendledger.js';
import { parseConfig, pauseFilePath } from './core/config.js';
import type { Config } from './core/config.js';
import { XError } from './core/errors.js';
import { createSpendLedger } from './core/ledger.js';
import { createLogger } from './core/log.js';
import type { Logger } from './core/log.js';
import { resolvePolicy } from './core/policy.js';
import type { Clock, LogSink, Random, Sleep } from './core/ports.js';
import type { OAuthScope } from './core/tooldef.js';
import { composeServer } from './mcp/compose.js';
import { SERVER_VERSION } from './mcp/server.js';

/**
 * The CFG-5 startup contract: one legible stderr line, non-zero exit, silent stdout. A
 * reason can carry line breaks of its own (an operator path, a multi-line error message),
 * so they are folded into single spaces rather than trusted to be absent.
 */
function fatal(reason: string): never {
  process.stderr.write(`x-mcp-ai: fatal: ${oneLine(reason)}\n`);
  process.exit(1);
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

/** The one place log lines leave the process: stderr, one line each (docs/04 §6, MCP-1). */
const stderrSink: LogSink = (line) => {
  process.stderr.write(`${line}\n`);
};

/**
 * The logger for one run, at the configured X_MCP_LOG_LEVEL. Every non-fatal notice
 * (CFG-6/CFG-8/CFG-9, AUTH-12) and every X request line goes through it; the configured
 * secrets are redacted by value on top of the §6 pattern set.
 */
function loggerFor(config: Config): Logger {
  return createLogger({
    level: config.logLevel,
    sink: stderrSink,
    clock: { now: () => Date.now() },
    secrets: [config.bearerToken, config.oauth2.clientSecret],
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Leading-`~` expansion for the operator-supplied profiles path (PLAT-3). */
function expandLeadingTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/** The parsed profiles document plus any non-fatal startup notices it produced (CFG-6). */
interface ProfilesLoad {
  readonly value: unknown;
  readonly warnings: readonly string[];
}

/**
 * CFG-6 permission hygiene: the profiles file may carry client secrets and bearer tokens,
 * so it gets the SAME rule as the token file — group/other-readable is a warning, not a
 * refusal. Warning rather than fatal is deliberate: unlike the token file, which this
 * server writes and therefore owns, the profiles file is authored by the operator, and
 * refusing to start over a file we never created would be a footgun. Windows has no POSIX
 * permission model, so the check is skipped there (PLAT-2).
 */
function profilesPermissionWarning(file: string): string[] {
  if (process.platform === 'win32') return [];
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    return []; // Unreadable files are already fatal at the read below.
  }
  if ((mode & 0o077) === 0) return [];
  return [
    `profiles file ${file} is readable by group or other (mode ${(mode & 0o777).toString(8)}); ` +
      'it may hold credentials — restrict it with `chmod 600`.',
  ];
}

/**
 * Read + parse the optional profiles file (CFG-6). `parseConfig` validates the selected
 * profile's CONTENT; physically reading the file is this root's I/O to do. An unreadable
 * or non-JSON file is a startup error, never a silent fallback.
 */
function loadProfilesJson(env: NodeJS.ProcessEnv): ProfilesLoad {
  const raw = env.X_MCP_PROFILES_FILE?.trim();
  if (raw === undefined || raw === '') return { value: undefined, warnings: [] };
  const file = expandLeadingTilde(raw);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    fatal(`cannot read profiles file "${file}" — ${errorMessage(error)}`);
  }
  const warnings = profilesPermissionWarning(file);
  try {
    return { value: JSON.parse(text), warnings };
  } catch (error) {
    fatal(`profiles file "${file}" is not valid JSON — ${errorMessage(error)}`);
  }
}

/**
 * The validated config plus the notices raised BEFORE validation. `Config.warnings` is
 * built by `parseConfig` and cannot carry a finding about the file that fed it, so the
 * two lists are merged by the caller rather than folded into `Config`.
 */
interface ConfigLoad {
  readonly config: Config;
  readonly warnings: readonly string[];
}

function loadConfig(): ConfigLoad {
  const profiles = loadProfilesJson(process.env);
  try {
    return {
      config: parseConfig(process.env, profiles.value, { execArgv: process.execArgv }),
      warnings: profiles.warnings,
    };
  } catch (error) {
    // parseConfig throws a `validation` XError carrying one legible reason (CFG-5).
    fatal(XError.is(error) ? error.message : errorMessage(error));
  }
}

/**
 * AUTH-12 — the token file's permission warning at startup, only when the file backend is
 * the one `createConfiguredTokenStore` will actually build (OAuth2, no keychain).
 */
function tokenFileWarnings(config: Config): string[] {
  if (config.authMode !== 'oauth2' || config.tokenKeychain || config.tokenFile === undefined) {
    return [];
  }
  return tokenFileStartupWarnings(config.tokenFile);
}

function serve(): void {
  const { config, warnings } = loadConfig();
  const logger = loggerFor(config);
  const permissionWarnings = tokenFileWarnings(config);

  // Non-fatal startup notices (CFG-6/CFG-7/CFG-8, AUTH-12) are `warn` lines on stderr ONLY,
  // so stdout stays protocol-pure (MCP-1) at every log level. `silent` and `error` drop the
  // ordinary ones; the security ones (file permissions, base URL, proxy) are always written
  // (LOG-11).
  // The file-permission findings come first: "your credentials file is world-readable"
  // outranks "unknown X_MCP_* variable".
  for (const warning of [...warnings, ...permissionWarnings]) logger.security(warning);
  for (const warning of config.warnings) {
    if (config.securityWarnings.includes(warning)) logger.security(warning);
    else logger.warn(warning);
  }

  // AUTH-12 — when the check above found a too-wide/ACL-unenforced token file (always
  // printed, LOG-11), tell the real file-backed store not to print the identical finding again the
  // first time it loads (previously a genuine duplicate: this line, then the store's own
  // load()-time check). Tied to the finding, not just to whether oauth2/file mode
  // is in play, so a file that only becomes too-wide AFTER startup is still caught by the
  // store's own check.
  const { createServer } = composeServer(config, {
    tokenFilePermissionAlreadyReported: permissionWarnings.length > 0,
    logSink: stderrSink,
  });

  // MCP-3 — graceful shutdown: a host that is done closes our stdin (EOF) or signals us;
  // every path closes the server once and exits cleanly instead of lingering or crashing.
  // MCP-3 — stdout on a pipe is asynchronous, so exiting the instant the server closes can
  // truncate a response that is still buffered: a `tools/list` frame is ~74 kB, far past a
  // 64 kB pipe buffer, so a host that closes stdin immediately after writing its request
  // receives a half-written JSON frame. Flush first — but bounded, because a peer that has
  // stopped reading must never make us linger.
  const FLUSH_TIMEOUT_MS = 1_000;
  const flushStdout = (): Promise<void> =>
    new Promise((resolve) => {
      if (process.stdout.writableLength === 0) {
        resolve();
        return;
      }
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(settle, FLUSH_TIMEOUT_MS);
      // An empty write's callback runs after every previously queued write has flushed.
      process.stdout.write('', settle);
    });

  // Serves both protocol revisions; the client's first message decides which one (ADR 0004).
  const connection = serveStdio(createServer, {
    onerror: (error) => logger.warn(`MCP connection: ${oneLine(error.message)}`),
  });

  let closing = false;
  const shutdown = (code: number): void => {
    if (closing) return;
    closing = true;
    void connection
      .close()
      .catch(() => undefined)
      .then(flushStdout)
      .then(() => process.exit(code));
  };
  process.stdin.once('end', () => shutdown(0));
  process.stdin.once('close', () => shutdown(0));
  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  // MCP-3 — a vanished host breaks the stdout pipe; EPIPE must exit quietly, never enter
  // a write-crash-write loop.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(0);
    fatal(`stdout error — ${errorMessage(error)}`);
  });
}

// --- CLI subcommand composition (INT-7) ------------------------------------------------

const cliClock: Clock = { now: () => Date.now() };
// The CLI sleep must unref() its timer: a pending authorize callback-timeout must never
// hold the process open after a successful exchange (T-204 seam note).
const cliSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
const cliRandom: Random = {
  float: () => Math.random(),
  uuid: () => randomUUID(),
  bytes: (n) => new Uint8Array(randomBytes(n)),
};
const writeLine =
  (stream: NodeJS.WriteStream) =>
  (line: string): void => {
    stream.write(`${line}\n`);
  };

async function runAuthorize(rest: readonly string[]): Promise<number> {
  const { config, warnings } = loadConfig();
  const logger = loggerFor(config);
  for (const warning of warnings) logger.security(warning);
  // Whichever backend the server will READ from is the one authorize must WRITE to — the
  // selector is shared with mcp/compose precisely so the two cannot disagree. app-only
  // mode resolves nothing, and minting a user token there would be meaningless.
  const tokenStore = createConfiguredTokenStore(config, cliClock, cliSleep, {
    warn: (message) => logger.warn(message),
  });
  if (tokenStore === undefined) {
    fatal('authorize needs an OAuth2 token store (X_MCP_AUTH_MODE=oauth2)');
  }
  const run = createAuthorizeCli({
    oauth: {
      clientId: config.oauth2.clientId ?? '',
      ...(config.oauth2.clientSecret !== undefined
        ? { clientSecret: config.oauth2.clientSecret }
        : {}),
      tokenUrl: new URL('/2/oauth2/token', config.baseUrl).toString(),
    },
    policyScopes: () => policyScopesOf(config),
    tokenStore,
    http: createFetchTokenExchangeHttp(undefined, { logger, clock: cliClock }),
    random: cliRandom,
    clock: cliClock,
    sleep: cliSleep,
    listen: createNodeLoopbackListen(),
    readLine: createStdinReadLine(),
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
    openBrowser: createSystemBrowserOpener(),
    lookUpAccount: createAccountLookup(config.baseUrl, undefined, { logger, clock: cliClock }),
    ...(config.expectUser !== undefined ? { expectUser: config.expectUser } : {}),
  });
  return run(rest);
}

/** The composed registry is what `serve` would register, so the set cannot drift from it. */
function policyScopesOf(config: Config): readonly OAuthScope[] {
  return scopesForPolicy(
    composeServer(config, { logSink: stderrSink }).registry.all(),
    resolvePolicy(config.policy),
  );
}

async function runDoctor(rest: readonly string[]): Promise<number> {
  const run = createDoctorCli({
    env: process.env,
    execArgv: process.execArgv,
    fs: {
      // lstat, not stat — the doctor reports on symlinks instead of following them.
      stat: (p) =>
        fsp.lstat(p).then(
          (s): DoctorStat => ({
            kind: s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other',
            mode: s.mode & 0o777,
            mtimeMs: s.mtimeMs,
          }),
          () => null,
        ),
      readFile: (p) => fsp.readFile(p, 'utf8'),
    },
    http: async (url) => {
      const response = await fetch(url);
      return { status: response.status, apiVersion: response.headers.get('api-version') };
    },
    loadGrant: async (config) => {
      // Silent: doctor itself reports the permissions this store would warn about.
      const store = createConfiguredTokenStore(config, cliClock, cliSleep, {
        warn: () => undefined,
      });
      const pair = await store?.load();
      if (pair === undefined || pair === null) return null;
      return {
        ...(pair.account !== undefined ? { account: pair.account } : {}),
        ...(pair.scopes !== undefined ? { scopes: pair.scopes } : {}),
      };
    },
    policyScopes: policyScopesOf,
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
    clock: cliClock,
  });
  return run(rest);
}

/**
 * Q17 — `revoke`: the same store selector `authorize` and the server use, so the pair that is
 * revoked and deleted is the one the server would have read.
 */
async function runRevoke(rest: readonly string[]): Promise<number> {
  const { config, warnings } = loadConfig();
  const logger = loggerFor(config);
  for (const warning of warnings) logger.security(warning);
  const tokenStore = createConfiguredTokenStore(config, cliClock, cliSleep, {
    warn: (message) => logger.warn(message),
  });
  if (tokenStore === undefined) {
    fatal('revoke needs an OAuth2 token store (X_MCP_AUTH_MODE=oauth2)');
  }
  const run = createRevokeCli({
    oauth: {
      clientId: config.oauth2.clientId ?? '',
      ...(config.oauth2.clientSecret !== undefined
        ? { clientSecret: config.oauth2.clientSecret }
        : {}),
      revokeUrl: new URL(REVOKE_ENDPOINT_PATH, config.baseUrl).toString(),
    },
    tokenStore,
    http: createFetchTokenExchangeHttp(undefined, { logger, clock: cliClock }),
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
  });
  return run(rest);
}

/** Q17 — `spend`: read-only over the Q15 ledger and the Q16 audit file; no X call. */
async function runSpend(rest: readonly string[]): Promise<number> {
  const { config, warnings } = loadConfig();
  const logger = loggerFor(config);
  for (const warning of warnings) logger.security(warning);
  const { ledgerFile, mode, dailyUsd, monthlyUsd } = config.budget;
  const auditFile = config.auditFile;
  const run = createSpendCli({
    ...(ledgerFile !== undefined
      ? {
          ledger: () =>
            createSpendLedger({
              store: createFileLedgerStore(ledgerFile),
              clock: cliClock,
              mode,
              ...(dailyUsd !== undefined ? { dailyUsd } : {}),
              ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
            }).snapshot(),
        }
      : {}),
    ...(auditFile !== undefined
      ? {
          readAudit: () =>
            fsp.readFile(auditFile, 'utf8').catch((error: unknown) => {
              if ((error as { code?: unknown }).code === 'ENOENT') return null;
              throw error;
            }),
        }
      : {}),
    clock: cliClock,
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
  });
  return run(rest);
}

/**
 * Q53 — `init`: writes one MCP client's config file, then hands over to the two commands above.
 * They read `process.env`, so the variables of the entry are set there first.
 */
async function runInit(rest: readonly string[]): Promise<number> {
  const run = createInitCli({
    env: process.env,
    home: homedir(),
    platform: process.platform,
    version: SERVER_VERSION,
    interactive: process.stdin.isTTY && process.stdout.isTTY,
    readLine: createStdinReadLine(),
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
    clock: cliClock,
    doctor: (env) => {
      Object.assign(process.env, env);
      return runDoctor([]);
    },
    authorize: (env, args) => {
      Object.assign(process.env, env);
      return runAuthorize(args);
    },
  });
  return run(rest);
}

/**
 * Q72 — `call`: one tool call through the composed server, so with the startup notices, the
 * file-backed ledger, counters and audit of `serve`. The first SIGINT/SIGTERM cancels the
 * call and lets it settle; a second one ends the process.
 */
async function runCall(rest: readonly string[]): Promise<number> {
  const { config, warnings } = loadConfig();
  const logger = loggerFor(config);
  const permissionWarnings = tokenFileWarnings(config);
  for (const warning of [...warnings, ...permissionWarnings]) logger.security(warning);
  for (const warning of config.warnings) {
    if (config.securityWarnings.includes(warning)) logger.security(warning);
    else logger.warn(warning);
  }
  const interrupt = new AbortController();
  process.once('SIGINT', () => interrupt.abort());
  process.once('SIGTERM', () => interrupt.abort());
  const run = createCallCli({
    createServer: () =>
      composeServer(config, {
        tokenFilePermissionAlreadyReported: permissionWarnings.length > 0,
        logSink: stderrSink,
      }).createServer(),
    signal: interrupt.signal,
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
  });
  return run(rest);
}

/** `pause` / `resume` (Q68): the flag's path from the environment, no other configuration. */
function pauseDeps(): PauseDeps {
  const file = pauseFilePath(process.env);
  return {
    file,
    read: pauseFlagReader(file),
    write: (pause) => {
      writePauseFlag(file, pause);
    },
    remove: () => removePauseFlag(file),
    clock: cliClock,
    stdout: writeLine(process.stdout),
    stderr: writeLine(process.stderr),
  };
}

const CLI_COMMANDS: Partial<Record<Subcommand, (rest: readonly string[]) => Promise<number>>> = {
  authorize: runAuthorize,
  doctor: runDoctor,
  revoke: runRevoke,
  spend: runSpend,
  init: runInit,
  call: runCall,
  pause: (rest) => Promise.resolve(createPauseCli(pauseDeps())(rest)),
  resume: (rest) => Promise.resolve(createResumeCli(pauseDeps())(rest)),
};

// docs/04 §6 — a failing log write must never fail (or crash) the process: a closed stderr
// pipe surfaces as an asynchronous 'error' event, which would otherwise be thrown as an
// uncaught exception. stdout keeps its own handler (MCP-3, in `serve`).
process.stderr.on('error', () => undefined);

const { command, rest } = parseSubcommand(process.argv.slice(2));
const run = CLI_COMMANDS[command];
if (run !== undefined) {
  run(rest)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      fatal(errorMessage(error));
    });
} else {
  try {
    serve();
  } catch (error) {
    fatal(errorMessage(error));
  }
}
