// CLI `init` — guided setup (Q53, docs/07 §30 INIT-*). It prints what the X app needs, adds
// the server entry to ONE MCP client's user-level config file, runs `doctor`, and offers
// `authorize`.
//
// The config file belongs to another program, so the rules are strict:
//   • the path comes from a fixed table (home directory plus the client's own documented
//     override variable), never from an argument, and symlinks below that base are refused;
//   • the file must be strict JSON of the documented shape, or it is left alone;
//   • the new entry is inserted as text: every existing byte stays where it was;
//   • the change is shown and confirmed first, the old bytes are kept in a private backup, and
//     the write is a temp file plus rename;
//   • values from the file are never printed (they can be credentials of other servers), and
//     no credential is written: the client id is an env reference where the client documents
//     one, a placeholder otherwise.
//
// Config paths and shapes were read from each client's documentation on 2026-12-26; the sources
// are listed in docs/08 (Q53).

import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import type { Clock } from '../core/ports.js';
import { DEFAULT_SCOPES } from '../api/oauth2/signin.js';
import { CALLBACK_PATH, DEFAULT_MANUAL_REDIRECT_PORT, LOOPBACK_HOST } from './authorize.js';

export const INIT_CLIENTS = ['claude-code', 'claude-desktop', 'cursor', 'vscode'] as const;
export type InitClient = (typeof INIT_CLIENTS)[number];

const USAGE = `usage: x-mcp-ai init [--client <${INIT_CLIENTS.join('|')}>] [--dry-run] [--yes]`;

const SERVER_KEY = 'x';
const SERVERS = 'mcpServers';
const CLIENT_ID_VAR = 'X_MCP_CLIENT_ID';
const CLIENT_ID_PLACEHOLDER = 'your-oauth2-client-id';

type Env = Readonly<Record<string, string | undefined>>;

/** Everything `init` touches besides the config file itself, injected. */
export interface InitDeps {
  readonly env: Env;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  /** The exact version the entry pins. */
  readonly version: string;
  /** Whether a human can answer questions on this terminal. */
  readonly interactive: boolean;
  readonly readLine: (prompt: string) => Promise<string>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly clock: Clock;
  /** Run `doctor` / `authorize` with these variables on top of the current environment. */
  readonly doctor: (env: Readonly<Record<string, string>>) => Promise<number>;
  readonly authorize: (
    env: Readonly<Record<string, string>>,
    args: readonly string[],
  ) => Promise<number>;
}

/** A refusal: the message is printed on stderr and the exit code is 1. */
class InitError extends Error {}

// --- The clients -----------------------------------------------------------------------

export interface InitTarget {
  /** The directory the path is built on; nothing below it may be a symlink. */
  readonly base: string;
  readonly file: string;
}

interface ClientSpec {
  readonly label: string;
  /** `null` when a variable the documented path needs is not set. */
  readonly target: (home: string, env: Env, platform: NodeJS.Platform) => InitTarget | null;
  /** How a config value refers to an environment variable, where the client documents it. */
  readonly clientId: string;
  /** Fields next to `command`, `args` and `env`. */
  readonly before: Readonly<Record<string, unknown>>;
  readonly after: Readonly<Record<string, unknown>>;
  readonly activate: string;
}

const pathFor = (platform: NodeJS.Platform): path.PlatformPath =>
  platform === 'win32' ? path.win32 : path.posix;

/** `<override or default base>/<rest>`; an empty override counts as unset. */
function under(
  platform: NodeJS.Platform,
  override: string | undefined,
  overrideRest: readonly string[],
  home: string,
  rest: readonly string[],
): InitTarget {
  const p = pathFor(platform);
  if (override !== undefined && override !== '') {
    return { base: override, file: p.join(override, ...overrideRest) };
  }
  return { base: home, file: p.join(home, ...rest) };
}

const CLIENTS: Readonly<Record<InitClient, ClientSpec>> = {
  'claude-code': {
    label: 'Claude Code',
    target: (home, env, platform) =>
      under(platform, env.CLAUDE_CONFIG_DIR, ['.claude.json'], home, ['.claude.json']),
    clientId: `\${${CLIENT_ID_VAR}}`,
    before: { type: 'stdio' },
    after: {},
    activate: 'Start a new Claude Code session; `/mcp` shows the server.',
  },
  'claude-desktop': {
    label: 'Claude Desktop',
    target: (home, env, platform) => {
      const p = pathFor(platform);
      const rest = ['Claude', 'claude_desktop_config.json'];
      if (platform === 'win32') {
        const base = env.APPDATA;
        return base === undefined || base === '' ? null : { base, file: p.join(base, ...rest) };
      }
      const dir = platform === 'darwin' ? ['Library', 'Application Support'] : ['.config'];
      return { base: home, file: p.join(home, ...dir, ...rest) };
    },
    clientId: CLIENT_ID_PLACEHOLDER,
    before: {},
    after: {},
    activate: 'Quit Claude Desktop completely and start it again.',
  },
  cursor: {
    label: 'Cursor',
    target: (home, _env, platform) => under(platform, undefined, [], home, ['.cursor', 'mcp.json']),
    clientId: `\${env:${CLIENT_ID_VAR}}`,
    before: { type: 'stdio' },
    after: {},
    activate: 'Restart Cursor.',
  },
  vscode: {
    label: 'VS Code (Copilot)',
    target: (home, env, platform) =>
      under(platform, env.COPILOT_HOME, ['mcp-config.json'], home, ['.copilot', 'mcp-config.json']),
    clientId: `\${${CLIENT_ID_VAR}}`,
    before: { type: 'stdio' },
    after: { tools: ['*'] },
    activate: 'Restart VS Code.',
  },
};

/** The one config file `init` may write for a client. Pure. */
export function configTarget(
  client: InitClient,
  home: string,
  env: Env,
  platform: NodeJS.Platform,
): InitTarget {
  const target = CLIENTS[client].target(home, env, platform);
  if (target === null) {
    throw new InitError(`cannot locate the ${CLIENTS[client].label} config: APPDATA is not set`);
  }
  if (!pathFor(platform).isAbsolute(target.base)) {
    throw new InitError(
      `cannot locate the ${CLIENTS[client].label} config: its base directory is not an absolute path`,
    );
  }
  return target;
}

/** The entry `init` adds: read-only, with a hard session cap, like the README example. Pure. */
export function serverEntry(client: InitClient, version: string): Record<string, unknown> {
  const spec = CLIENTS[client];
  return {
    ...spec.before,
    command: 'npx',
    args: ['-y', `x-mcp-ai@${version}`],
    env: {
      X_MCP_AUTH_MODE: 'oauth2',
      [CLIENT_ID_VAR]: spec.clientId,
      X_MCP_POLICY: 'read-only',
      X_MCP_CREDIT_BUDGET: '5.00',
      X_MCP_BUDGET_MODE: 'hard',
    },
    ...spec.after,
  };
}

// --- Inserting a member without touching the rest of the text -----------------------------

interface Member {
  readonly key: string;
  readonly keyStart: number;
  readonly valueStart: number;
  readonly valueEnd: number;
}

interface ObjectSpan {
  /** Index of `{`. */
  readonly start: number;
  /** Index of the matching `}`. */
  readonly end: number;
  readonly members: readonly Member[];
}

function skipSpace(text: string, from: number): number {
  let i = from;
  while (/[ \t\r\n]/.test(text.charAt(i))) i += 1;
  return i;
}

/** The index after the string that starts at `from`. */
function skipString(text: string, from: number): number {
  let i = from + 1;
  while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

/** The index after the value that starts at `from`. */
function skipValue(text: string, from: number): number {
  if (text[from] === '"') return skipString(text, from);
  let i = from;
  let depth = 0;
  for (;;) {
    const c = text.charAt(i);
    if (c === '"') {
      i = skipString(text, i);
      continue;
    }
    if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') {
      if (depth === 0) return i;
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (depth === 0 && (c === '' || /[,\s]/.test(c))) return i;
    i += 1;
  }
}

/** The members of the object that starts at `start`. `text` must already have parsed as JSON. */
function scanObject(text: string, start: number): ObjectSpan {
  const members: Member[] = [];
  let i = skipSpace(text, start + 1);
  while (text[i] !== '}') {
    const keyStart = i;
    i = skipString(text, i);
    const key = JSON.parse(text.slice(keyStart, i)) as string;
    const valueStart = skipSpace(text, skipSpace(text, i) + 1);
    const valueEnd = skipValue(text, valueStart);
    members.push({ key, keyStart, valueStart, valueEnd });
    i = skipSpace(text, valueEnd);
    if (text[i] === ',') i = skipSpace(text, i + 1);
  }
  return { start, end: i, members };
}

/** The indentation of the line `index` starts, or `null` when it is not first on its line. */
function indentAt(text: string, index: number): string | null {
  let from = index;
  while (from > 0 && /[ \t]/.test(text.charAt(from - 1))) from -= 1;
  return from > 0 && text[from - 1] === '\n' ? text.slice(from, index) : null;
}

/**
 * Add `key: value` as the last member. The layout follows the members already there; an empty
 * object is laid out at `outer`, or on one line when `outer` is `null`.
 */
function insertMember(
  text: string,
  span: ObjectSpan,
  key: string,
  value: unknown,
  unit: string,
  outer: string | null,
): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const last = span.members.at(-1);
  const lead = last !== undefined ? indentAt(text, last.keyStart) : outer;
  const inner = last !== undefined || lead === null ? lead : lead + unit;
  const member =
    inner === null
      ? `${JSON.stringify(key)}: ${JSON.stringify(value)}`
      : `${JSON.stringify(key)}: ${JSON.stringify(value, null, unit)}`.replaceAll(
          '\n',
          eol + inner,
        );
  if (last !== undefined) {
    const separator = inner === null ? ', ' : `,${eol}${inner}`;
    return text.slice(0, last.valueEnd) + separator + member + text.slice(last.valueEnd);
  }
  const body = inner === null ? member : `${eol}${inner}${member}${eol}${lead ?? ''}`;
  return `${text.slice(0, span.start + 1)}${body}${text.slice(span.end)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What has to happen to a config file. */
export type InitPlan =
  /** An entry that already starts this server; it is never edited. */
  | { readonly kind: 'present'; readonly key: string; readonly entry: Record<string, unknown> }
  | { readonly kind: 'add'; readonly text: string };

/** Whether an entry starts this server: the npm package, a checkout or the bundle. */
function startsThisServer(entry: unknown): entry is Record<string, unknown> {
  if (!isObject(entry)) return false;
  const args: unknown[] = Array.isArray(entry.args) ? entry.args : [];
  return [entry.command, ...args].some(
    (part) => typeof part === 'string' && /(^|[\\/\s])x-mcp(-ai)?($|[@\\/.\s])/.test(part),
  );
}

/** The version in `x-mcp-ai@<version>`, or `null` when the entry pins none. */
function pinnedVersion(entry: Record<string, unknown>): string | null {
  const args: unknown[] = Array.isArray(entry.args) ? entry.args : [];
  for (const arg of args) {
    const match = typeof arg === 'string' ? /^x-mcp-ai@(\d[\w.+-]*)$/.exec(arg) : null;
    if (match) return match[1] ?? null;
  }
  return null;
}

/** Decide the change for `text` (`null` = the file does not exist). Pure; throws a refusal. */
export function planConfig(text: string | null, entry: Record<string, unknown>): InitPlan {
  if (text === null) {
    const doc = { [SERVERS]: { [SERVER_KEY]: entry } };
    return { kind: 'add', text: `${JSON.stringify(doc, null, 2)}\n` };
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    // The parser's message quotes the file, which can hold credentials.
    throw new InitError('the file is not valid JSON');
  }
  if (!isObject(doc)) throw new InitError('the file is not a JSON object');

  const root = scanObject(text, skipSpace(text, 0));
  const found = root.members.filter((m) => m.key === SERVERS);
  if (found.length > 1) throw new InitError(`the file has more than one "${SERVERS}" key`);
  const rootIndent = root.members[0] && indentAt(text, root.members[0].keyStart);
  const unit =
    rootIndent === undefined || rootIndent === null || rootIndent === '' ? '  ' : rootIndent;

  const [member] = found;
  if (member === undefined) {
    const value = { [SERVER_KEY]: entry };
    return { kind: 'add', text: insertMember(text, root, SERVERS, value, unit, '') };
  }
  const servers = doc[SERVERS];
  if (!isObject(servers)) throw new InitError(`"${SERVERS}" in the file is not an object`);

  if (Object.hasOwn(servers, SERVER_KEY)) {
    const current = servers[SERVER_KEY];
    if (startsThisServer(current)) return { kind: 'present', key: SERVER_KEY, entry: current };
    throw new InitError(`the file already has another server named "${SERVER_KEY}"`);
  }
  for (const [key, current] of Object.entries(servers)) {
    if (startsThisServer(current)) return { kind: 'present', key, entry: current };
  }
  const span = scanObject(text, member.valueStart);
  const outer = indentAt(text, member.keyStart);
  return { kind: 'add', text: insertMember(text, span, SERVER_KEY, entry, unit, outer) };
}

// --- The file ----------------------------------------------------------------------------

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

async function lstatOrNull(p: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(p);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  }
}

/** Refuse anything between the base and the file that could lead somewhere else. */
async function assertPlainPath({ base, file }: InitTarget): Promise<void> {
  const parts = path.relative(base, path.dirname(file)).split(path.sep).filter(Boolean);
  let dir = base;
  for (const part of parts) {
    dir = path.join(dir, part);
    const stats = await lstatOrNull(dir);
    if (stats === null) break;
    if (stats.isSymbolicLink()) {
      throw new InitError(
        `${dir} is a symbolic link; init writes only to the client's own location`,
      );
    }
    if (!stats.isDirectory()) throw new InitError(`${dir} is not a directory`);
  }
  const stats = await lstatOrNull(file);
  if (stats?.isSymbolicLink() === true) {
    throw new InitError(
      `${file} is a symbolic link; init writes only to the client's own location`,
    );
  }
  if (stats !== null && !stats.isFile()) throw new InitError(`${file} is not a regular file`);
}

interface ConfigFile {
  readonly bytes: Buffer;
  readonly mode: number;
}

async function readConfig(target: InitTarget): Promise<ConfigFile | null> {
  await assertPlainPath(target);
  const stats = await lstatOrNull(target.file);
  if (stats === null) return null;
  return { bytes: await readFile(target.file), mode: Number(stats.mode) & 0o777 };
}

function decode(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new InitError('the file is not valid UTF-8');
  }
}

/** Create `file` (never replace one) and flush it. */
async function createFile(file: string, data: string | Buffer, mode: number): Promise<void> {
  const handle = await open(file, 'wx', mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Write the new text; resolves the backup's path, or `null` for a file that was not there. */
async function writeConfig(
  target: InitTarget,
  before: ConfigFile | null,
  text: string,
  clock: Clock,
): Promise<string | null> {
  const { file } = target;
  // The human may have taken minutes to answer, and the client writes this file too.
  const now = await readConfig(target);
  if (now === null ? before !== null : before === null || !now.bytes.equals(before.bytes)) {
    throw new InitError(`${file} changed in the meantime; run init again`);
  }
  if (before === null) {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await createFile(file, text, 0o600);
    return null;
  }
  const stamp = new Date(clock.now()).toISOString().replace(/[-:.]/g, '');
  const backup = `${file}.x-mcp-backup-${stamp}`;
  await createFile(backup, before.bytes, 0o600);
  const temp = `${file}.x-mcp-tmp-${stamp}`;
  try {
    await createFile(temp, text, 0o600);
    await chmod(temp, before.mode);
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
  return backup;
}

// --- The command -------------------------------------------------------------------------

interface InitArgs {
  readonly client?: InitClient;
  readonly dryRun: boolean;
  readonly yes: boolean;
}

function isClient(value: string | undefined): value is InitClient {
  return (INIT_CLIENTS as readonly (string | undefined)[]).includes(value);
}

function parseArgs(rest: readonly string[]): InitArgs | string {
  let client: InitClient | undefined;
  let dryRun = false;
  let yes = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? '';
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--yes') yes = true;
    else if (arg === '--client' || arg.startsWith('--client=')) {
      const value = arg === '--client' ? rest[(i += 1)] : arg.slice('--client='.length);
      if (!isClient(value)) return `unknown client "${value ?? ''}"`;
      client = value;
    } else return `unknown argument "${arg}"`;
  }
  return { ...(client !== undefined ? { client } : {}), dryRun, yes };
}

const CALLBACK_URL = `http://${LOOPBACK_HOST}:${String(DEFAULT_MANUAL_REDIRECT_PORT)}${CALLBACK_PATH}`;
/** X matches the callback URL exactly, so the port must be the registered one. */
const AUTHORIZE_ARGS = ['--port', String(DEFAULT_MANUAL_REDIRECT_PORT)] as const;

function printChecklist(out: (line: string) => void): void {
  out('1. X app (https://console.x.com, "User authentication settings")');
  out('   App type:     Native App (a public client: PKCE, no client secret)');
  out(`   Callback URL: ${CALLBACK_URL}`);
  out('   Scopes:       nothing to set on the app; `authorize` requests these:');
  for (let i = 0; i < DEFAULT_SCOPES.length; i += 5) {
    out(`                 ${DEFAULT_SCOPES.slice(i, i + 5).join(' ')}`);
  }
  out(`   Copy the OAuth 2.0 Client ID and set it as ${CLIENT_ID_VAR}. It is not a secret.`);
  out('');
}

const isYes = (answer: string): boolean => /^y(es)?$/i.test(answer.trim());

async function chooseClient(deps: InitDeps): Promise<InitClient> {
  INIT_CLIENTS.forEach((client, i) => {
    deps.stdout(`   ${String(i + 1)}) ${client}`);
  });
  const answer = (await deps.readLine('   Which client? ')).trim();
  const picked = /^\d$/.test(answer) ? INIT_CLIENTS[Number(answer) - 1] : answer;
  if (!isClient(picked)) throw new InitError(`unknown client "${answer}"`);
  return picked;
}

/**
 * The variables the client will give the server. A reference or the placeholder is left out,
 * so the value from the current environment, if any, stays in force.
 */
function entryEnv(entry: Record<string, unknown>): Record<string, string> {
  const env: Record<string, string> = {};
  if (!isObject(entry.env)) return env;
  for (const [key, value] of Object.entries(entry.env)) {
    if (!key.startsWith('X_MCP_') || typeof value !== 'string') continue;
    if (value.includes('${') || value === CLIENT_ID_PLACEHOLDER) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Build the `init` command. `0` = the entry is in place (or the human declined the change, or
 * `--dry-run`) and nothing failed; `1` = a refusal, or a failing `doctor` or `authorize`.
 */
export function createInitCli(deps: InitDeps): (rest: readonly string[]) => Promise<number> {
  return async (rest) => {
    const args = parseArgs(rest);
    if (typeof args === 'string') {
      deps.stderr(`x-mcp-ai init: ${args}`);
      deps.stderr(USAGE);
      return 1;
    }
    if (args.client === undefined && !deps.interactive) {
      deps.stderr('x-mcp-ai init: no terminal to ask on; name the client with --client');
      deps.stderr(USAGE);
      return 1;
    }
    try {
      return await runInit(deps, args);
    } catch (error) {
      const reason = error instanceof InitError ? error.message : `file error ${codeOf(error)}`;
      deps.stderr(`x-mcp-ai init: ${reason}`);
      return 1;
    }
  };
}

async function runInit(deps: InitDeps, args: InitArgs): Promise<number> {
  const out = deps.stdout;
  printChecklist(out);
  out('2. MCP client');
  const client = args.client ?? (await chooseClient(deps));
  const spec = CLIENTS[client];
  const target = configTarget(client, deps.home, deps.env, deps.platform);
  const entry = serverEntry(client, deps.version);
  out(`   ${spec.label}: ${target.file}`);

  const before = await readConfig(target);
  let plan: InitPlan;
  try {
    plan = planConfig(before === null ? null : decode(before.bytes), entry);
  } catch (error) {
    if (error instanceof InitError) {
      out('   Nothing was changed. The entry to add by hand:');
      printEntry(out, '  ', entry);
      throw new InitError(`${target.file}: ${error.message}`);
    }
    throw error;
  }

  if (plan.kind === 'present') {
    out(`   Already configured as "${plan.key}"; the file is left as it is.`);
    const pinned = pinnedVersion(plan.entry);
    if (pinned !== null && pinned !== deps.version) {
      out(`   It pins x-mcp-ai@${pinned}; this command is ${deps.version}.`);
    }
  } else {
    out(
      before === null
        ? '   This file will be created with:'
        : `   This will be added to "${SERVERS}":`,
    );
    printEntry(out, '+ ', entry);
    if (before !== null) out('   Everything else in the file stays as it is; a backup is kept.');
    if (args.dryRun) {
      out('   Dry run: nothing was written.');
      return 0;
    }
    if (!args.yes) {
      if (!deps.interactive) {
        throw new InitError('nothing was written; pass --yes to write without a question');
      }
      out(`   Close ${spec.label} first: it may write this file too.`);
      if (!isYes(await deps.readLine('   Write it? [y/N] '))) {
        out('   Nothing was written.');
        return 0;
      }
    }
    const backup = await writeConfig(target, before, plan.text, deps.clock);
    out(`   Written: ${target.file}`);
    if (backup !== null) out(`   Backup:  ${backup}`);
  }
  if (args.dryRun) return 0;

  const active = plan.kind === 'present' ? plan.entry : entry;
  const env = entryEnv(active);
  const setting = (name: string): string => (env[name] ?? deps.env[name] ?? '').trim();
  const clientIdKnown = setting(CLIENT_ID_VAR) !== '';
  if (plan.kind === 'add') {
    out(
      spec.clientId === CLIENT_ID_PLACEHOLDER
        ? `   Replace "${CLIENT_ID_PLACEHOLDER}" in the file with your Client ID.`
        : `   The entry reads ${CLIENT_ID_VAR} from the environment ${spec.label} starts in. If it is ` +
            'not set there, put the Client ID in the file instead.',
    );
    out(`   ${spec.activate}`);
  }

  out('');
  out('3. Check');
  const health = await deps.doctor(env);

  out('');
  out('4. Sign in');
  const command = `npx -y x-mcp-ai@${deps.version} authorize ${AUTHORIZE_ARGS.join(' ')}`;
  if (setting('X_MCP_AUTH_MODE') !== 'oauth2') {
    out('   Not needed: this entry does not use OAuth 2.0.');
    return health;
  }
  if (health !== 0 || !clientIdKnown || !deps.interactive) {
    out(
      `   When the check passes, run this once with X_MCP_AUTH_MODE=oauth2 and ${CLIENT_ID_VAR} set:`,
    );
    out(`   ${command}`);
    return health;
  }
  if (!isYes(await deps.readLine('   Sign in to X in the browser now? [y/N] '))) {
    out(`   Later: ${command}`);
    return 0;
  }
  return deps.authorize(env, AUTHORIZE_ARGS);
}

function printEntry(
  out: (line: string) => void,
  mark: string,
  entry: Record<string, unknown>,
): void {
  const text = `${JSON.stringify(SERVER_KEY)}: ${JSON.stringify(entry, null, 2)}`;
  for (const line of text.split('\n')) out(`   ${mark}${line}`);
}
