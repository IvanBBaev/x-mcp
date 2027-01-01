import type { RawCountsResponse } from '../api/endpoints/search.js';
import { apiError } from '../core/errors.js';
import { expansionRows } from '../core/include/group.js';
import { toCursor } from '../core/paginate.js';
import { ALL_MISSING_NOTE } from '../core/render-shapes.js';
import { rawSummary, renderMissing, toIso, UNTRUSTED_CONTENT_NOTE } from '../core/render.js';

/** DRIFT-5: select the first usable counter, including a reported zero. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Both recent and full-archive histograms use the same X response fields. */
export function renderCounts(
  res: RawCountsResponse | null | undefined,
  notes: readonly string[],
  raw: boolean,
) {
  if (res === null || typeof res !== 'object' || Array.isArray(res)) {
    throw apiError('X returned no usable histogram response envelope.');
  }
  if (raw) {
    const length = Array.isArray(res.data) ? res.data.length : 0;
    return { data: res, summary: rawSummary(`${length} raw bucket(s).`) };
  }
  // Keep sparse objects, but a null or non-object isn't a zero-count interval.
  const counts = expansionRows(res.data).map((bucket) => {
    const start = toIso(bucket.start);
    const end = toIso(bucket.end);
    return {
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined ? { end } : {}),
      count: count(bucket.post_count) ?? count(bucket.tweet_count) ?? 0,
    };
  });
  // The reported total can cover more than this page. Sum only as a last resort.
  const reported = count(res.meta?.total_post_count) ?? count(res.meta?.total_tweet_count);
  const total = reported ?? counts.reduce((sum, bucket) => sum + bucket.count, 0);
  const damaged =
    res.data !== undefined && (!Array.isArray(res.data) || counts.length !== res.data.length);
  const missing = renderMissing(res.errors);
  const reportNotes = [...notes];
  if (damaged) reportNotes.push('Unreadable buckets omitted.');
  if (missing.length > 0) {
    // REND-2: a refused page is not evidence that the query matched no posts.
    reportNotes.push(
      counts.length === 0 ? ALL_MISSING_NOTE : 'Some results are unavailable. See missing[].',
    );
    reportNotes.push(UNTRUSTED_CONTENT_NOTE);
  }
  const partial = damaged || missing.length > 0;
  if (partial) {
    reportNotes.push(
      reported === undefined ? 'Total covers readable buckets only.' : 'Total as reported by X.',
    );
  }
  const continuation = toCursor(res.meta?.next_token);
  const data = {
    counts,
    total,
    ...(missing.length > 0 ? { missing } : {}),
    ...(continuation !== undefined ? { next_token: continuation } : {}),
    ...(reportNotes.length > 0 ? { note: reportNotes.join(' ') } : {}),
  };
  if (missing.length > 0 && counts.length === 0 && reported === undefined) {
    return { data, summary: 'Histogram unavailable. See missing[] for details.' };
  }
  if (partial) {
    const source = reported === undefined ? 'in readable buckets' : 'reported by X';
    return { data, summary: `Partial histogram. ${total} posts ${source}.` };
  }
  return { data, summary: `${total} posts across ${counts.length} buckets.` };
}
