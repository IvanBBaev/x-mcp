// What a paged or batched read can cost at most — docs/07 COST-3, CONC-2. Pure `core`.
//
// The budget is charged BEFORE the request and settled after it, so what `hard` mode holds
// back is the pre-call estimate. That estimate must be the most the call can cost: with one
// resource held for a page of 1000, one call, or a few in parallel, walks past the cap.
// A list tool therefore derives the size it sends and the size it reserves from the SAME
// function (`pageSize`), so the two cannot drift apart. The settlement then refunds the
// resources X did not return.

import { COST_TABLE } from './budget.js';
import { clampMaxResults } from './paginate.js';
import type { PageBounds } from './paginate.js';
import { rawMaxResults } from './render.js';
import type { CostClass, CostEstimate } from './tooldef.js';

/** The input fields that decide a page's size. */
export interface PageSizeInput {
  readonly max_results?: number | undefined;
  readonly raw?: boolean | undefined;
}

/** An endpoint's `max_results` window plus the size used when the caller names none. */
export interface PageSpec {
  readonly bounds: PageBounds;
  /** Page size for an omitted `max_results`. */
  readonly fallback: number;
}

/**
 * Page size for an omitted `max_results`, per endpoint family. X's OpenAPI document (2.175)
 * states a default for the first group, so those tools leave the parameter out and only
 * price it (user search sends it too, through the helper it shares with the follower
 * lists). It states none for the second group: those tools SEND the value below, because
 * a reservation based on an undocumented default would not be a ceiling.
 */
export const PAGE_DEFAULTS = {
  // Documented by X.
  search: 10,
  dm: 100,
  list: 100,
  userSearch: 100,
  // Not documented by X — sent explicitly.
  homeTimeline: 100,
  userPosts: 10,
  socialGraph: 100,
  bookmarks: 100,
  /** X says a folder page currently holds at most 20, whatever is asked for. */
  bookmarkFolders: 20,
} as const satisfies Record<string, number>;

/** The largest page this input can fetch: the clamped request, the raw cap, or the default. */
export function pageSize(input: PageSizeInput, page: PageSpec): number {
  const clamped =
    input.max_results === undefined
      ? undefined
      : clampMaxResults(input.max_results, page.bounds).value;
  return input.raw === true ? rawMaxResults(clamped) : (clamped ?? page.fallback);
}

/** Reserve a full page at the class price (COST-3). */
export function pageCost(cls: CostClass, input: PageSizeInput, page: PageSpec): CostEstimate {
  const units = pageSize(input, page);
  return {
    class: cls,
    units,
    note:
      `A page is reserved in full before it is read: up to ${units} × $${COST_TABLE[cls]}; ` +
      'what X does not return is refunded. Lower `max_results` to reserve less.',
  };
}

/** Reserve one resource per distinct reference in a batch lookup (COST-3). */
export function batchCost(cls: CostClass, count: number): CostEstimate {
  const units = Math.max(1, count);
  return {
    class: cls,
    units,
    note:
      `A batch is reserved in full before it is read: up to ${units} × $${COST_TABLE[cls]}; ` +
      'what X does not return is refunded. Ask for fewer at a time to reserve less.',
  };
}
