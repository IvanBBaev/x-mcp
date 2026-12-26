// The own-data probe: which numbers does X return about a post of the signed-in account, and
// what do the reads cost that have no published price? Owned by the live-test slice; the rules
// of harness/probes.ts apply.
//
// It creates one post with an image, because the private metrics and both analytics endpoints
// answer only about the account's own posts and media, and deletes it at the end.

import { randomUUID } from 'node:crypto';

import { createPost, deletePost } from '../../../src/api/endpoints/posts.js';
import type { ResolvedCost } from '../../../src/core/budget.js';

import { withCleanup } from './cleanup.js';
import { createMeter, createRemovable, probeText, signedInId, uploadPng } from './probes.js';
import type { Prober, ProbeOutcome, WriteProbeOptions } from './probes.js';

/** No published price: declared at the most a user read costs, twice over. */
const ANALYTICS: ResolvedCost = { class: 'r:post', usd: 0.02 };
/** One post, and its image in case X bills that as well. */
const OWN_POST: ResolvedCost = { class: 'r:post', units: 2 };
/** The smallest page recent search accepts, billed for each post on it. */
const SEARCH: ResolvedCost = { class: 'r:post', units: 10 };

const DAY_MS = 86_400_000;

interface OwnPost {
  readonly attachments?: { readonly media_keys?: readonly string[] };
  readonly non_public_metrics?: object;
  readonly organic_metrics?: object;
  readonly edit_controls?: object;
}

/** X takes whole seconds and refuses an end in the future. */
const timestamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

function verdict(outcome: ProbeOutcome<unknown>, value: unknown): string {
  if (!outcome.ok) return `REFUSED ${String(outcome.rejection.status)}`;
  return value === undefined ? 'ACCEPTED, NOT RETURNED' : `HONOURED ${JSON.stringify(value)}`;
}

/** Private metrics, the edit window, both analytics endpoints, followers and articles. */
export async function runOwnProbes(prober: Prober, options: WriteProbeOptions): Promise<void> {
  const { log } = prober;
  const userId = await signedInId(prober, options.account);
  const nonce = randomUUID();
  const meter = createMeter(prober);

  await meter('at the start');
  await meter('after nothing but a balance reading');

  await prober.probe('own followers', { class: 'r:user' }, (http) =>
    http.send<unknown>({
      method: 'GET',
      path: `/2/users/${encodeURIComponent(userId)}/followers`,
      query: { max_results: '1' },
      scopes: ['tweet.read', 'users.read', 'follows.read'],
    }),
  );
  await meter('after one own follower');

  const articles = await prober.probe('search for articles', SEARCH, (http) =>
    http.send<{ readonly data?: readonly { readonly article?: object }[] }>({
      method: 'GET',
      path: '/2/tweets/search/recent',
      query: { query: 'url:"x.com/i/article"', max_results: '10', 'tweet.fields': 'article' },
    }),
  );
  if (articles.ok) {
    const found = (articles.value.data ?? []).find((post) => post.article !== undefined);
    log(
      `tweet.fields=article: ${
        found?.article === undefined
          ? 'INCONCLUSIVE — accepted, no post on the page has an article'
          : `HONOURED, keys ${Object.keys(found.article).join(', ')}`
      }`,
    );
  }

  await withCleanup(
    async (scope) => {
      const mediaId = await uploadPng(prober, 'tweet_image');
      const label = 'own post for metrics';
      const id = await createRemovable(prober, scope, {
        label,
        nonce,
        create: (http) =>
          createPost(http, {
            text: probeText(nonce, label),
            ...(mediaId !== undefined ? { mediaIds: [mediaId] } : {}),
          }),
        remove: (http, postId) => deletePost(http, { id: postId }),
      });
      if (id === undefined) {
        log('own metrics and analytics: SKIPPED — X refused the post');
        return;
      }

      const read = await prober.probe('own post with private metrics', OWN_POST, (http) =>
        http.send<{ readonly data?: readonly OwnPost[] }>({
          method: 'GET',
          path: '/2/tweets',
          query: {
            ids: id,
            'tweet.fields': 'attachments,non_public_metrics,organic_metrics,edit_controls',
          },
          scopes: ['tweet.read', 'users.read'],
        }),
      );
      const own = read.ok ? read.value.data?.[0] : undefined;
      for (const field of ['non_public_metrics', 'organic_metrics', 'edit_controls'] as const) {
        log(`tweet.fields=${field}: ${verdict(read, own?.[field])}`);
      }

      const now = Date.now();
      const range = { start_time: timestamp(now - DAY_MS), end_time: timestamp(now) };
      await meter('before the analytics');
      await prober.probe(
        'post analytics',
        ANALYTICS,
        (http) =>
          http.send<unknown>({
            method: 'GET',
            path: '/2/tweets/analytics',
            query: {
              ids: id,
              ...range,
              granularity: 'total',
              'analytics.fields': 'impressions,likes,engagements',
            },
            scopes: ['tweet.read', 'users.read'],
          }),
        { showBody: true },
      );
      await meter('after the post analytics');

      const mediaKey = own?.attachments?.media_keys?.[0];
      if (mediaKey === undefined) {
        log('probe media analytics: SKIPPED — the own post came back without a media key');
        return;
      }
      await prober.probe(
        'media analytics',
        ANALYTICS,
        (http) =>
          http.send<unknown>({
            method: 'GET',
            path: '/2/media/analytics',
            query: {
              media_keys: mediaKey,
              ...range,
              granularity: 'total',
              'media_analytics.fields': 'video_views,playback_start',
            },
            scopes: ['tweet.read'],
          }),
        { showBody: true },
      );
      await meter('after the media analytics');
    },
    { log },
  );
}
