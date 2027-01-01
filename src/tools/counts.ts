import type { RawCountsResponse } from '../api/endpoints/search.js';
import { toCursor } from '../core/paginate.js';
import { toIso } from '../core/render.js';

/** DRIFT-5: select the first usable counter, including a reported zero. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Both recent and full-archive histograms use the same X response fields. */
export function compactCounts(res: RawCountsResponse, notes: readonly string[]) {
  const counts = (res.data ?? []).map((bucket) => {
    const start = toIso(bucket.start);
    const end = toIso(bucket.end);
    return {
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined ? { end } : {}),
      count: count(bucket.post_count) ?? count(bucket.tweet_count) ?? 0,
    };
  });
  // The reported total can cover more than this page. Sum only as a last resort.
  const total =
    count(res.meta?.total_post_count) ??
    count(res.meta?.total_tweet_count) ??
    counts.reduce((sum, bucket) => sum + bucket.count, 0);
  const continuation = toCursor(res.meta?.next_token);
  const data = {
    counts,
    total,
    ...(continuation !== undefined ? { next_token: continuation } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
  };
  return { data, summary: `${total} posts across ${counts.length} buckets.` };
}
