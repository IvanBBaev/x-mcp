// zod → JSON-Schema conversion for `tools/list` (T-130), over zod v4's built-in
// `toJSONSchema`. SDK v2 no longer exports a converter of its own; the two options below are
// the ones the v1 wrapper passed, so the advertised schemas did not change with the SDK.

import type { Tool } from '@modelcontextprotocol/server';
import { z } from 'zod';

import type { AnyToolDef } from '../core/tooldef.js';

/**
 * Drop the safe-integer sentinel bounds zod v4's `toJSONSchema` stamps on every bare
 * `.int()` (±(2^53 − 1) — its runtime parse limit, not a contract of any tool). Left in,
 * they bloat every integer field in `tools/list` (the context budget pays for them on
 * every conversation) and render as a nonsense range in the generated docs. Explicit
 * `.min()`/`.max()` bounds are untouched — no real field uses these exact values.
 */
function stripSafeIntSentinels(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripSafeIntSentinels(item);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;
  if (record['minimum'] === Number.MIN_SAFE_INTEGER) delete record['minimum'];
  if (record['maximum'] === Number.MAX_SAFE_INTEGER) delete record['maximum'];
  for (const value of Object.values(record)) stripSafeIntSentinels(value);
}

/**
 * The `inputSchema` advertised for one tool. Every catalog tool declares a strict
 * `z.object(...)` input (the registry's parse contract), which is exactly the
 * object-schema shape MCP requires — the cast narrows zod's general JSON-Schema type to it.
 */
export function toolInputSchema(tool: AnyToolDef): Tool['inputSchema'] {
  const schema = z.toJSONSchema(tool.input, { target: 'draft-7', io: 'input' });
  stripSafeIntSentinels(schema);
  // The converter stamps `"$schema": "http://json-schema.org/draft-07/schema#"` on every
  // input (2,184 B across the catalog). MCP 2025-11-25 makes `$schema` optional and defines
  // the dialect of a schema without one; nothing in these schemas depends on draft-07, and
  // the outputSchemas never carried it, so dropping it is free (review 13 H1).
  delete schema.$schema;
  return schema as Tool['inputSchema'];
}
