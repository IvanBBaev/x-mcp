// The `include` contract (Q48): a named group of opt-in fields on a read tool.
//
// A caller names a group in `include`; the group widens the request (more field-selector
// values, never another call) and renders what came back under `extra.<group name>` of the
// compact shape. Without `include` nothing here runs, so the request, the result and the
// price stay what they were.
//
// Adding a group: one file in this directory exporting an `IncludeGroup`, and one line in
// ./index.ts. The tool's schema, its description and the endpoint wrapper derive from that
// list. The registry, the tool handler and core/render are not edited.
//
// What a group must keep to:
//   - It declares its own raw fields by extending `RawTweet` / `RawIncludes` in its file.
//   - Third-party text goes through ./../sanitize before it lands in the result (REND-6).
//   - Whatever X left out is left out of the result; `render` never throws (REND-5).
//   - It requests only fields billed with the resource already being read. A field with a
//     price of its own needs a check in the tool's schema. A group that needs a user-context
//     token declares `credential: 'user'`, and its tool's schema refuses it under app-only.

import type { RawIncludes } from '../render.js';

/** Query parameter -> the values a group adds to it, e.g. `{ expansions: ['…'] }`. */
export type IncludeRequest = Readonly<Record<string, readonly string[]>>;

/** One opt-in field group on resource `R` (a raw post, a raw user). */
export interface IncludeGroup<R> {
  /** The value a caller passes in `include`, and the key the result takes under `extra`. */
  readonly name: string;
  /** What the group adds, for the parameter description. Model-visible: keep it short. */
  readonly adds: string;
  readonly request: IncludeRequest;
  /** Set when X answers the group's fields only for a user-context token. */
  readonly credential?: 'user';
  /** The value for `extra[name]`, or `undefined` when this resource has nothing to show. */
  readonly render: (raw: R, includes: RawIncludes) => object | undefined;
}

/** Keep the first usable expansion array, including an empty one, and skip broken rows. */
export function expansionRows<T extends object>(
  ...sources: readonly (readonly T[] | undefined)[]
): T[] {
  const rows = sources.find((source): boolean => Array.isArray(source));
  if (rows === undefined) return [];
  // Return a fresh array so callers can order rows without changing the raw response.
  return rows.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row));
}

/** Do not coerce damaged expansion fields into handles, media URLs or message text. */
export function expansionText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The query with every group's values appended to its comma-separated lists. X declares the
 * lists `uniqueItems`, so a value already requested is not repeated.
 */
export function widenQuery(
  query: Readonly<Record<string, string>>,
  groups: readonly { readonly request: IncludeRequest }[],
): Readonly<Record<string, string>> {
  const widened: Record<string, string> = { ...query };
  for (const { request } of groups) {
    for (const [param, values] of Object.entries(request)) {
      const current = widened[param]?.split(',') ?? [];
      widened[param] = [...new Set([...current, ...values])].join(',');
    }
  }
  return widened;
}

/** The `extra` block for one resource, or `undefined` when no group had anything to show. */
export function renderExtra<R>(
  groups: readonly IncludeGroup<R>[],
  raw: R,
  includes: RawIncludes | undefined,
): Readonly<Record<string, object>> | undefined {
  const entries = groups.flatMap((group): [string, object][] => {
    const value = group.render(raw, includes ?? {});
    return value === undefined ? [] : [[group.name, value]];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
