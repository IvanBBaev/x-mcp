// The clip and bulk-bookmark probe. Owned by the live-test slice; the rules of
// harness/probes.ts apply.
//
// Both questions need posts of someone else: a clip needs a video longer than two minutes, and
// a bulk bookmark needs more than one post. One search on a public agency's account supplies
// both. The clip post and the bookmarks are removed at the end.

import { randomUUID } from 'node:crypto';

import { createPostRequest, deletePost } from '../../../src/api/endpoints/posts.js';
import { BOOKMARK_USD } from '../../../src/core/budget.js';
import type { ResolvedCost } from '../../../src/core/budget.js';

import { withCleanup } from './cleanup.js';
import { UNDO_INTERACTION, createMeter, createRemovable, probeText, signedInId } from './probes.js';
import type { Prober, WriteProbeOptions } from './probes.js';

/** Ten posts, and as much again in case X bills the expanded media. */
const SEARCH: ResolvedCost = { class: 'r:post', units: 20 };
/** Billed once for the request or once for each post: the larger of the two is declared. */
const BULK = 2;
const BOOKMARKS: ResolvedCost = { class: 'w:action', usd: BULK * BOOKMARK_USD };

const MIN_SOURCE_MS = 120_000;
const CLIP_SECONDS = 5;

interface VideoSearch {
  readonly data?: readonly {
    readonly id: string;
    readonly attachments?: { readonly media_keys?: readonly string[] };
  }[];
  readonly includes?: {
    readonly media?: readonly { readonly media_key?: string; readonly duration_ms?: number }[];
  };
}

/** The first post whose only attachment is a video long enough to be clipped. */
function clippable(found: VideoSearch): string | undefined {
  const durations = new Map(
    (found.includes?.media ?? []).map((media) => [media.media_key, media.duration_ms ?? 0]),
  );
  return found.data?.find((post) => {
    const keys = post.attachments?.media_keys ?? [];
    return keys.length === 1 && (durations.get(keys[0]) ?? 0) > MIN_SOURCE_MS;
  })?.id;
}

/** A five-second clip of a public video, and two bookmarks in one request. */
export async function runVideoProbes(prober: Prober, options: WriteProbeOptions): Promise<void> {
  const { log } = prober;
  const userId = await signedInId(prober, options.account);
  const nonce = randomUUID();
  const meter = createMeter(prober);
  const bookmarks = `/2/users/${encodeURIComponent(userId)}/bookmarks`;

  const search = await prober.probe('search for public videos', SEARCH, (http) =>
    http.send<VideoSearch>({
      method: 'GET',
      path: '/2/tweets/search/recent',
      query: {
        query: 'from:nasa has:videos -is:retweet',
        max_results: '10',
        'tweet.fields': 'attachments',
        expansions: 'attachments.media_keys',
        'media.fields': 'duration_ms',
      },
    }),
  );
  const found = search.ok ? search.value : {};

  await withCleanup(
    async (scope) => {
      await meter('before the clip and the bookmarks');
      const source = clippable(found);
      if (source === undefined) {
        log('probe clip: SKIPPED — no single video longer than two minutes was found');
      } else {
        const label = 'post with a clip';
        const id = await createRemovable(prober, scope, {
          label,
          nonce,
          create: (http) => {
            const request = createPostRequest({ text: probeText(nonce, label) });
            const clip = { post_id: source, start_seconds: 0, end_seconds: CLIP_SECONDS };
            return http.send({ ...request, body: { ...(request.body as object), clip } });
          },
          remove: (http, postId) => deletePost(http, { id: postId }),
        });
        log(`clip: ${id === undefined ? 'REFUSED' : 'ACCEPTED'}`);
        await meter('after the clip');
      }

      const targets = (found.data ?? []).slice(0, BULK).map((post) => post.id);
      if (targets.length < BULK) {
        log('probe bulk bookmark: SKIPPED — the search found fewer than two posts');
        return;
      }
      const undo = (): void => {
        for (const id of targets) {
          scope.defer(`remove bookmark ${id}`, async () => {
            await prober.must(`remove bookmark ${id}`, UNDO_INTERACTION, (http) =>
              http.send<unknown>({
                method: 'DELETE',
                path: `${bookmarks}/${encodeURIComponent(id)}`,
                scopes: ['tweet.read', 'users.read', 'bookmark.write'],
              }),
            );
          });
        }
      };
      let accepted;
      try {
        const outcome = await prober.probe('two bookmarks in one request', BOOKMARKS, (http) =>
          http.send<unknown>({
            method: 'POST',
            path: bookmarks,
            body: { tweet_ids: targets },
            scopes: ['tweet.read', 'users.read', 'bookmark.write'],
          }),
        );
        accepted = outcome.ok;
      } catch (err) {
        // The bookmarks may have been added all the same.
        undo();
        throw err;
      }
      if (accepted) undo();
      await meter('after two bookmarks in one request');
    },
    { log },
  );
}
