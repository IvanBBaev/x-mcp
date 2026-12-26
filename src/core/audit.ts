// core/audit.ts — the write audit event and its id-only filter (Q16, docs/07 §22 AUDIT-*).
//
// The registry (core/registry) reports one event per call of a write tool (every cell that is
// not `read:*`) once the call has ended, whatever the outcome; an injected `AuditSink` writes
// it (the shipped one is api/auditlog, an opt-in JSONL file).
//
// WHAT AN EVENT MAY CARRY (docs/04 §6): the tool, its policy cell, the outcome, the error
// CLASS, the id of the local check that refused it, the cost charged, the `action` enum, and
// numeric ids — the targets named by the input and the ids the result produced. Never post or DM text, titles, names, descriptions, handles,
// URLs, file paths, tokens or any third-party content. The filter below enforces that by shape,
// not by a list of forbidden keys: a value is kept only when it is an all-digits id (or a DM
// conversation id `<digits>-<digits>`) under an id-shaped key, so free text cannot pass even
// when a future tool adds a field nobody thought of (AUDIT-3).
//
// Pure: no I/O, no clock. The sink adds the timestamp, the profile and the pid.

import type { ErrorClass } from './errors.js';
import { XError } from './errors.js';
import type { PolicyClass } from './tooldef.js';

/** How a write call ended. `refused`: before anything was sent; `failed`: after. */
export type AuditOutcome = 'ok' | 'refused' | 'failed' | 'dry_run';

/** Id fields of an event: one id as a string, several as an array. */
export type AuditIds = Readonly<Record<string, string | readonly string[]>>;

/** One audited write call. Key order is the order the file line shows. */
export interface AuditEvent {
  readonly tool: string;
  readonly cell: PolicyClass;
  readonly outcome: AuditOutcome;
  /** The typed error class of a `refused` or `failed` call; never its message. */
  readonly error?: ErrorClass;
  /** The local write check that refused the call (core/guards); never what it matched. */
  readonly check?: string;
  /** What this call was charged: 0 for a refusal or a dry run (AUDIT-4). */
  readonly cost_usd: number;
  /** The `action` enum of a `*_set` tool (`like`, `unlike`, `add`, …). */
  readonly action?: string;
  /** Ids the input named (the post replied to, the user followed, the list changed). */
  readonly target?: AuditIds;
  /** Ids the result carried (the created post, the uploaded media, the new list). */
  readonly result?: AuditIds;
}

/** Where events go. `record` must not throw; the registry guards it anyway (AUDIT-6). */
export interface AuditSink {
  record(event: AuditEvent): void;
}

/** Every cell that is not a read is audited: write, destructive. */
export function isAuditedCell(cell: PolicyClass): boolean {
  return !cell.startsWith('read:');
}

/** Input keys that name a post or a user by reference (id, handle or URL — only ids pass). */
const TARGET_KEYS: ReadonlySet<string> = new Set(['post', 'user', 'participant']);
/** Id-shaped keys: `id`, `ids`, `*_id`, `*_ids`. */
const ID_KEY = /^(?:id|ids|[a-z][a-z0-9_]*_ids?)$/;
/** A canonical X id (all digits), or a one-to-one DM conversation id (`<id>-<id>`). */
const ID_VALUE = /^\d{1,20}(?:-\d{1,20})?$/;
const ACTION_VALUE = /^[a-z_]{1,24}$/;
/** Bounds so one event stays one short line whatever a result carries. */
const MAX_IDS_PER_KEY = 25;
const MAX_KEYS = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The ids in one value: a single id string, or an array of them. Anything else yields none. */
function idList(value: unknown): string[] {
  if (typeof value === 'string') return ID_VALUE.test(value) ? [value] : [];
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string' && ID_VALUE.test(v));
  }
  return [];
}

/** Add `ids` under `key`, deduplicated, within the bounds. */
function collect(into: Map<string, string[]>, key: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  let list = into.get(key);
  if (list === undefined) {
    if (into.size >= MAX_KEYS) return;
    list = [];
    into.set(key, list);
  }
  for (const id of ids) {
    if (list.length >= MAX_IDS_PER_KEY) return;
    if (!list.includes(id)) list.push(id);
  }
}

function toIds(map: Map<string, string[]>): AuditIds | undefined {
  if (map.size === 0) return undefined;
  const out: Record<string, string | readonly string[]> = {};
  for (const [key, list] of map) out[key] = list.length === 1 ? (list[0] as string) : list;
  return out;
}

/**
 * The id-shaped keys one level below `key`: an object such as `dm`, or the object elements of
 * an array such as a thread's `posts`, reported under `<key>.<inner>`. Deeper levels are not
 * walked, so one event stays one short line.
 */
function collectChildren(into: Map<string, string[]>, key: string, value: unknown): void {
  const children = Array.isArray(value) ? value : [value];
  for (const child of children) {
    if (!isRecord(child)) continue;
    for (const [inner, innerValue] of Object.entries(child)) {
      if (ID_KEY.test(inner)) collect(into, `${key}.${inner}`, idList(innerValue));
    }
  }
}

/**
 * The ids a validated input names: id-shaped keys plus the post/user reference keys at the
 * top level, and id-shaped keys one level down (a thread's `posts.media_ids`).
 */
export function targetIds(input: unknown): AuditIds | undefined {
  if (!isRecord(input)) return undefined;
  const map = new Map<string, string[]>();
  for (const [key, value] of Object.entries(input)) {
    if (ID_KEY.test(key) || TARGET_KEYS.has(key)) collect(map, key, idList(value));
    else collectChildren(map, key, value);
  }
  return toIds(map);
}

/**
 * The ids a result's data carries: id-shaped keys at the top level, and one level down (an
 * object such as `dm` or the elements of an array such as a thread's `posts`).
 */
export function resultIds(data: unknown): AuditIds | undefined {
  if (!isRecord(data)) return undefined;
  const map = new Map<string, string[]>();
  for (const [key, value] of Object.entries(data)) {
    if (ID_KEY.test(key)) collect(map, key, idList(value));
    else collectChildren(map, key, value);
  }
  return toIds(map);
}

/** The `action` enum of a validated input, when it has one of the expected shape. */
export function auditAction(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const action = input['action'];
  return typeof action === 'string' && ACTION_VALUE.test(action) ? action : undefined;
}

/** The error class of whatever a call threw; anything that is not an XError is `api`. */
export function auditErrorClass(err: unknown): ErrorClass {
  return err instanceof XError ? err.kind : 'api';
}
