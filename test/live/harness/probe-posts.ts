// The posting probe: does X honour an idempotency key, does it charge for a post it refuses,
// and may this account edit a post? Owned by the live-test slice; the rules of
// harness/probes.ts apply. Every post that goes through is deleted at the end.

import { randomUUID } from 'node:crypto';

import { createPost, createPostRequest, deletePost } from '../../../src/api/endpoints/posts.js';
import type { EndpointInvoker } from '../../../src/core/tooldef.js';

import { withCleanup } from './cleanup.js';
import { createMeter, createRemovable, probeText, signedInId } from './probes.js';
import type { CreateStep, Prober, WriteProbeOptions } from './probes.js';

type Create = CreateStep['create'];

/**
 * `create` with an `Idempotency-Key`. The production client sends no caller-chosen headers, so
 * the header is added to the global `fetch` for the length of this one call, and only to
 * `POST /2/tweets`: a token refresh in between goes out unchanged. The probes run one request
 * at a time.
 */
function withIdempotencyKey(key: string, replayed: (value: string) => void, create: Create) {
  return async (http: EndpointInvoker): ReturnType<Create> => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (init?.method !== 'POST' || url.pathname !== '/2/tweets') return original(input, init);
      const headers = new Headers(init.headers);
      headers.set('idempotency-key', key);
      const response = await original(input, { ...init, headers });
      replayed(response.headers.get('idempotency-replayed') ?? 'absent');
      return response;
    };
    try {
      return await create(http);
    } finally {
      globalThis.fetch = original;
    }
  };
}

/** A keyed post sent twice, a duplicate, a post with two cashtags, and an edit. */
export async function runPostProbes(prober: Prober, options: WriteProbeOptions): Promise<void> {
  const { log } = prober;
  await signedInId(prober, options.account);
  const nonce = randomUUID();
  const key = randomUUID();
  const meter = createMeter(prober);

  await withCleanup(
    async (scope) => {
      const post = (
        label: string,
        create: Create,
        known: CreateStep['known'] = [],
      ): Promise<string | undefined> =>
        createRemovable(prober, scope, {
          label,
          nonce,
          create,
          remove: (http, id) => deletePost(http, { id }),
          known,
        });
      const text = probeText(nonce, 'idempotency');
      const plain: Create = (http) => createPost(http, { text });
      const seen = { replayed: 'absent' };
      const keyed = withIdempotencyKey(key, (value) => (seen.replayed = value), plain);

      await meter('before the posts');
      const root = await post('post with an idempotency key', keyed);
      await meter('after the first post');
      if (root === undefined) {
        log('replay, duplicate and edit: SKIPPED — X refused the post they build on');
      } else {
        seen.replayed = 'absent';
        const again = await post('the same post with the same key', keyed, [root]);
        const answer =
          again === root
            ? 'REPLAYED — the same post id came back'
            : again === undefined
              ? 'NOT REPLAYED — refused, see the body above'
              : 'IGNORED — a second post was created';
        log(`Idempotency-Key: ${answer}; idempotency-replayed header: ${seen.replayed}`);
        await meter('after the replay');

        const duplicate = await post('duplicate post without a key', plain, [root, again]);
        log(`duplicate post: ${duplicate === undefined ? 'REFUSED' : 'ACCEPTED'}`);
        await meter('after the duplicate');
      }

      const cashtags = await post('post with two cashtags', (http) =>
        createPost(http, { text: `${probeText(nonce, 'cashtags')} $AAPL $MSFT` }),
      );
      log(`post with two cashtags: ${cashtags === undefined ? 'REFUSED' : 'ACCEPTED'}`);
      await meter('after the two cashtags');

      if (root === undefined) return;
      const edited = await post(
        'edit of the first post',
        (http) => {
          const request = createPostRequest({ text: probeText(nonce, 'edited') });
          const body = {
            ...(request.body as object),
            edit_options: { previous_post_id: root },
          };
          return http.send({ ...request, body });
        },
        [root],
      );
      log(`edit within the edit window: ${edited === undefined ? 'REFUSED' : 'ACCEPTED'}`);
      await meter('after the edit');
    },
    { log },
  );
}
