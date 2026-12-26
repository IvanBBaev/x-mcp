// The drafts probe: what do the draft endpoints cost, what do they refuse, and what does a
// listed draft look like? Owned by the live-test slice; the rules of harness/probes.ts apply.
//
// X publishes no price for drafts, so the answer is the credit balance before and after each
// step. Only drafts this run created are deleted, and nothing of another draft is printed but
// its shape. The create request has no field for a thread: whether one is listed as a thread
// shows only when the operator saved a thread as a draft in the app before the run.

import { randomUUID } from 'node:crypto';

import type { ResolvedCost } from '../../../src/core/budget.js';
import type { EndpointInvoker } from '../../../src/core/tooldef.js';

import { withCleanup } from './cleanup.js';
import { createMeter, createRemovable, probeText, signedInId } from './probes.js';
import type { Prober, WriteProbeOptions } from './probes.js';

const PATH = '/2/posts/drafts';
const SCOPES = ['tweet.read', 'tweet.write', 'users.read'] as const;

/** No published price: declared as if every draft on the page were billed as a post read. */
const PAGE = 5;
const LIST_DRAFTS: ResolvedCost = { class: 'r:post', units: PAGE };

interface DraftsAnswer {
  readonly data?: readonly {
    readonly id?: string;
    readonly thread?: readonly unknown[];
    readonly unsupported_content?: readonly unknown[];
  }[];
}

/** Create, list and delete one draft, and one draft with a field X says it refuses. */
export async function runDraftProbes(prober: Prober, options: WriteProbeOptions): Promise<void> {
  const { log } = prober;
  await signedInId(prober, options.account);
  const nonce = randomUUID();
  const meter = createMeter(prober);

  await withCleanup(
    async (scope) => {
      const draft = (label: string, extra: object): Promise<string | undefined> =>
        createRemovable(prober, scope, {
          label,
          nonce,
          create: (http) =>
            http.send({
              method: 'POST',
              path: PATH,
              body: { text: probeText(nonce, label), ...extra },
              scopes: [...SCOPES],
            }),
          remove: (http: EndpointInvoker, id) =>
            http.send<unknown>({
              method: 'DELETE',
              path: `${PATH}/${encodeURIComponent(id)}`,
              scopes: [...SCOPES],
            }),
        });

      await meter('before the drafts');
      const id = await draft('draft', {});
      await meter('after creating a draft');

      const listed = await prober.probe('list drafts', LIST_DRAFTS, (http) =>
        http.send<DraftsAnswer>({
          method: 'GET',
          path: PATH,
          query: { max_results: String(PAGE) },
          scopes: [...SCOPES],
        }),
      );
      if (listed.ok) {
        const drafts = listed.value.data ?? [];
        const threads = drafts.filter((entry) => entry.thread !== undefined).length;
        const partial = drafts.filter((entry) => entry.unsupported_content !== undefined).length;
        const own = id !== undefined && drafts.some((entry) => entry.id === id);
        log(
          `drafts listed: ${String(drafts.length)}; the new one ${own ? 'is' : 'is NOT'} among them; ` +
            `with thread: ${String(threads)}; with unsupported_content: ${String(partial)}`,
        );
      }
      await meter('after listing drafts');

      const unsupported = await draft('draft with reply_settings', { reply_settings: 'following' });
      log(
        `drafts with an unsupported field: ${unsupported === undefined ? 'REFUSED' : 'ACCEPTED'}`,
      );
      await meter('after the draft with an unsupported field');
    },
    { log },
  );
  await meter('after deleting what was created');
}
