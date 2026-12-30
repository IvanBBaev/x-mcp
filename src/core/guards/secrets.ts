// The outgoing secret scan (Q67, docs/07 §36 SCAN-*): a write whose text or URL carries
// credential material is refused before anything is sent, asked or charged.
//
// Opt-in: `X_MCP_BLOCK_PATTERNS` lists what refuses. The reserved entry `@builtin` turns on
// the built-in set below; every other entry is a plain, case-insensitive substring chosen by
// the operator. Patterns are deliberately not regular expressions: one written by hand and run
// over outgoing text can hang the process or match what nobody meant.
//
// The built-in set, by rule class:
//   - a PEM private-key block;
//   - this server's own bearer token and client secret, by value;
//   - the token and key formats the log layer removes (core/log `redactSecrets`), so the two
//     lists cannot drift apart.
//
// Not covered: the stored OAuth access and refresh tokens (the token store is asynchronous and
// a check is not), and text encoded or split so that it no longer looks like a secret.
//
// A pattern is a secret-like value itself. No message here repeats a pattern or the text that
// matched: a refusal names the rule class and the field, a startup error the entry's number.
// A refusal names no setting either (Q95, docs/04 §3); only the startup errors do.

import type { Config } from '../config.js';
import { policyError } from '../errors.js';
import { redactSecrets } from '../log.js';
import type { WriteGuard, WriteGuardFactory } from './guard.js';

/** The parsed `X_MCP_BLOCK_PATTERNS`. */
export interface BlockPatterns {
  /** The setting contains `@builtin`. */
  readonly builtin: boolean;
  /** The operator's substrings with their 1-based position in the setting. */
  readonly patterns: readonly BlockPattern[];
}

export interface BlockPattern {
  readonly entry: number;
  readonly text: string;
}

const NAME = 'X_MCP_BLOCK_PATTERNS';
export const MAX_BLOCK_PATTERNS = 50;
export const MIN_BLOCK_PATTERN_CHARS = 2;
export const MAX_BLOCK_PATTERN_CHARS = 200;

/**
 * Parse the setting (SCAN-2): entries separated by `,`, spaces around an entry ignored, `\,`
 * `\\` and `\@` for a literal comma, backslash and leading `@`. Anything doubtful is an error,
 * because a scan that silently does less than its operator wrote is worse than no start.
 */
export function parseBlockPatterns(value: string): BlockPatterns | { readonly error: string } {
  const entries = splitEntries(value);
  if (entries.length > MAX_BLOCK_PATTERNS) {
    return { error: `${NAME} takes at most ${MAX_BLOCK_PATTERNS} entries` };
  }
  let builtin = false;
  const patterns: BlockPattern[] = [];
  for (const [index, raw] of entries.entries()) {
    const entry = index + 1;
    const fail = (reason: string) => ({ error: `${NAME} entry ${entry} ${reason}` });
    if (raw === '@builtin') {
      builtin = true;
      continue;
    }
    if (raw === '') return fail('is empty (a comma inside a pattern is written \\,)');
    if (raw.startsWith('@')) {
      return fail(
        'starts with @ but is not @builtin (a pattern that starts with @ is written \\@)',
      );
    }
    if (/^builtin$/i.test(raw)) return fail('is the built-in set without its @ (write @builtin)');
    if (/\\(?![\\,@])/.test(raw.replace(/\\\\/g, ''))) {
      return fail('has a backslash that is not part of \\, \\\\ or \\@');
    }
    const text = raw.replace(/\\([\\,@])/g, '$1');
    if (text.length < MIN_BLOCK_PATTERN_CHARS || text.length > MAX_BLOCK_PATTERN_CHARS) {
      return fail(
        `must be ${MIN_BLOCK_PATTERN_CHARS} to ${MAX_BLOCK_PATTERN_CHARS} characters long`,
      );
    }
    patterns.push({ entry, text });
  }
  return { builtin, patterns };
}

/** Split at the commas no backslash protects; the entries keep their escapes. */
function splitEntries(value: string): string[] {
  const entries: string[] = [];
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '\\') {
      i += 1;
    } else if (value[i] === ',') {
      entries.push(value.slice(start, i));
      start = i + 1;
    }
  }
  entries.push(value.slice(start));
  return entries.map((entry) => entry.trim());
}

// --- The built-in set --------------------------------------------------------------------

/** Either marker of a PEM private key, of any kind (`RSA`, `EC`, `OPENSSH`, `ENCRYPTED`, …). */
const PRIVATE_KEY_RE = /-----(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY/i;

/** A shorter configured secret would match ordinary words (the limit of the log layer). */
const MIN_OWN_SECRET_CHARS = 8;

// Two of the log layer's shapes also fit ordinary writing: "Basic principles" and a long
// "AAAAAAAAAAAAAAAAAAAAAAAA". A log line loses nothing to that; a refused post does. Before
// the shared patterns run, both are defused unless what follows looks like a credential.
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic)(\s+|%20|\+)([A-Za-z0-9._~+/=%-]{8,})/gi;
const A_RUN_RE = /A{20,}([A-Za-z0-9%._~+/=-]*)/g;

function looksLikeCredential(run: string): boolean {
  return run.length >= 20 && /[A-Za-z]/.test(run) && /[0-9]/.test(run);
}

function hasTokenFormat(text: string): boolean {
  const defused = text
    .replace(AUTH_SCHEME_RE, (whole, gap: string, run: string) =>
      looksLikeCredential(run) ? whole : `${gap}${run}`,
    )
    .replace(A_RUN_RE, (whole, tail: string) => (looksLikeCredential(tail) ? whole : `A${tail}`));
  return redactSecrets(defused) !== defused;
}

// --- The guard ---------------------------------------------------------------------------

/** One rule: what it is called in a refusal, and whether a text breaks it. */
interface Rule {
  readonly name: string;
  readonly matches: (text: string) => boolean;
}

/** Case and Unicode composition do not separate a pattern from its text. */
function fold(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

function builtinRules(config: Config): readonly Rule[] {
  const own = [config.bearerToken, config.oauth2?.clientSecret]
    .filter((secret) => secret !== undefined && secret.length >= MIN_OWN_SECRET_CHARS)
    .flatMap((secret) => [secret as string, encodeURIComponent(secret as string)]);
  return [
    { name: 'a private key block', matches: (text) => PRIVATE_KEY_RE.test(text) },
    {
      name: "one of this server's own configured secrets",
      matches: (text) => own.some((secret) => text.includes(secret)),
    },
    { name: 'a token or key format', matches: hasTokenFormat },
  ];
}

function operatorRule({ entry, text }: BlockPattern): Rule {
  const needle = fold(text);
  return { name: `operator pattern ${entry}`, matches: (sent) => fold(sent).includes(needle) };
}

/**
 * Where in the input a text came from (`text`, `posts[1].text`). The path holds field names of
 * the tool's own strict schema and positions only, never a value.
 */
function pathOf(input: unknown, text: string, path = ''): string | undefined {
  if (input === text) return path;
  if (typeof input !== 'object' || input === null) return undefined;
  for (const [key, value] of Object.entries(input)) {
    const step = Array.isArray(input) ? `${path}[${key}]` : path === '' ? key : `${path}.${key}`;
    const found = pathOf(value, text, step);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `X_MCP_BLOCK_PATTERNS` as a write check; `undefined` while the setting is unset (SCAN-1). */
export const secretScanGuard: WriteGuardFactory = ({ config }): WriteGuard | undefined => {
  const settings = config.blockPatterns;
  if (settings === undefined) return undefined;
  const rules = [
    ...(settings.builtin ? builtinRules(config) : []),
    ...settings.patterns.map(operatorRule),
  ];
  return {
    id: 'secret-scan',
    applies: (tool) => tool.outbound !== undefined,
    check: (_tool, input, { outbound }) => {
      const parts = [
        ...(outbound?.texts ?? []).map((text, i) => ({ text, label: `text ${i + 1}` })),
        ...(outbound?.urls ?? []).map((text, i) => ({ text, label: `URL ${i + 1}` })),
      ];
      for (const { text, label } of parts) {
        const rule = rules.find(({ matches }) => matches(text));
        if (rule === undefined) continue;
        return policyError(
          `The field "${pathOf(input, text) ?? label}" matches ${rule.name}, which the ` +
            "operator's secret scan does not allow to leave. Remove it from the text.",
        );
      }
      return undefined;
    },
  };
};
