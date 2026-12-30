// Client `_meta` hints on tool definitions (Q76, docs/07 §42 HINT-*). Claude Code reads three
// keys from a tool's `_meta` in `tools/list` (code.claude.com/docs/en/mcp, read 2026-12-30):
//
//   * `anthropic/requiresUserInteraction: true` — the permission prompt shows on every call,
//     also in the `acceptEdits`, `auto` and `bypassPermissions` modes, with no "don't ask
//     again"; a run with nothing to answer the prompt denies the call. Opt-in here:
//     `X_MCP_REQUIRE_APPROVAL` names the write cells (or `all`) whose tools carry it.
//   * `anthropic/maxResultSizeChars: <n>` — a text result up to n characters (hard ceiling
//     500,000) stays in the conversation instead of being saved to a file at the default
//     50,000. Set on the post-page reads, whose full 100-post page passes 50,000 characters.
//   * `anthropic/alwaysLoad: true` — the tool loads upfront instead of behind tool search. Set
//     on `x_auth_status`, the call the server instructions ask for first.
//
// Other clients ignore the keys. `_meta` is not part of what a model sees (the context gate's
// model-visible view leaves it out), so the hints cost wire bytes only.

import type { PolicyClass } from './tooldef.js';
import { WRITE_CELLS } from './writerate.js';

/** The three Claude Code keys, spelled as its documentation spells them. */
export const REQUIRES_USER_INTERACTION_KEY = 'anthropic/requiresUserInteraction';
export const MAX_RESULT_SIZE_CHARS_KEY = 'anthropic/maxResultSizeChars';
export const ALWAYS_LOAD_KEY = 'anthropic/alwaysLoad';

/**
 * The raised result threshold, in characters. A full 100-post compact page runs about 40,000
 * to 100,000 characters (about 400 to 1,000 per post); 100,000 keeps such a page inline and
 * is about the 25,000 tokens Claude Code allows an MCP result by default. A larger page (the
 * archive's 500) still goes to a file, as it should.
 */
export const LARGE_RESULT_CHARS = 100_000;

/** The reads whose largest page passes Claude Code's default 50,000 characters. */
export const LARGE_RESULT_TOOLS: ReadonlySet<string> = new Set([
  'x_search_recent',
  'x_search_archive',
  'x_timeline_home',
  'x_timeline_user',
  'x_timeline_mentions',
  'x_list_timeline',
  'x_bookmarks_list',
  'x_bookmark_folder_posts',
]);

/** The tools that load upfront under tool search. */
export const ALWAYS_LOAD_TOOLS: ReadonlySet<string> = new Set(['x_auth_status']);

const WRITE_CELL_SET: ReadonlySet<string> = new Set(WRITE_CELLS);

/**
 * Parse `X_MCP_REQUIRE_APPROVAL` (HINT-1): `all` (every write cell) or comma-separated write
 * cells (`write:dm,destructive:content`). A read cell, an unknown cell or `all` mixed with
 * anything else is an error.
 */
export function parseRequireApproval(spec: string): { cells: PolicyClass[] } | { error: string } {
  const parts = spec
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (parts.length === 0) return { error: 'X_MCP_REQUIRE_APPROVAL has no entries' };
  if (parts.includes('all')) {
    if (parts.length > 1) {
      return { error: 'X_MCP_REQUIRE_APPROVAL is "all" or a list of write cells, not both' };
    }
    return { cells: [...WRITE_CELLS] };
  }
  const cells: PolicyClass[] = [];
  for (const part of parts) {
    if (!WRITE_CELL_SET.has(part)) {
      return {
        error: `X_MCP_REQUIRE_APPROVAL entry "${part}" is not "all" or a write cell (${WRITE_CELLS.join(', ')})`,
      };
    }
    if (!cells.includes(part as PolicyClass)) cells.push(part as PolicyClass);
  }
  return { cells };
}

/** The tool a hint is computed for: its name, its policy cell, whether the policy denies it. */
export interface HintedTool {
  readonly name: string;
  readonly policy: PolicyClass;
  readonly denied: boolean;
}

/**
 * The `_meta` object of one `tools/list` entry, or `undefined` for none (HINT-2..5). A denied
 * tool gets no approval hint: its call is refused by the policy anyway, so a prompt would ask
 * the human about a call that cannot happen.
 */
export function toolMeta(
  tool: HintedTool,
  approvalCells: readonly PolicyClass[] = [],
): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  if (!tool.denied && approvalCells.includes(tool.policy)) {
    meta[REQUIRES_USER_INTERACTION_KEY] = true;
  }
  if (LARGE_RESULT_TOOLS.has(tool.name)) meta[MAX_RESULT_SIZE_CHARS_KEY] = LARGE_RESULT_CHARS;
  if (ALWAYS_LOAD_TOOLS.has(tool.name)) meta[ALWAYS_LOAD_KEY] = true;
  return Object.keys(meta).length === 0 ? undefined : meta;
}
