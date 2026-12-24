// The names probe: which spelling of a field or expansion does X accept, and which one does it
// answer? Owned by the live-test slice; the rules of harness/probes.ts apply.
//
// X's OpenAPI document names several fields differently from its guides and from this server
// (KNOWN_DIFFERENCES in test/request-contract.test.ts). A 200 alone settles nothing: X may
// accept a value it does not know and leave it out. So each question is asked about a post that
// HAS the content, the older names are asked first as the control, and one nonsense value shows
// whether X checks values at all.

import type { ResolvedCost } from '../../../src/core/budget.js';
import type { EndpointInvoker } from '../../../src/core/tooldef.js';

import { STABLE_POST_ID } from './probes.js';
import type { ProbeOutcome, Prober } from './probes.js';

/** The list X's own reference uses as its example. */
const EXAMPLE_LIST_ID = '84839422';

interface Post {
  readonly id?: string;
  readonly author_id?: string;
  readonly note_tweet?: unknown;
  readonly note_post?: unknown;
  readonly referenced_tweets?: unknown;
  readonly referenced_posts?: unknown;
}

interface PostsAnswer {
  readonly data?: readonly Post[];
  readonly includes?: Readonly<Record<string, readonly unknown[] | undefined>>;
}

type Query = Readonly<Record<string, string>>;

/** The smallest page recent search accepts, billed for each post on it. */
const SEARCH: ResolvedCost = { class: 'r:post', units: 10 };

/**
 * One post with its expansions. Whether X bills an expanded object is not known, so the most
 * that can come back is declared: 3 posts and 3 users.
 */
const EXPANDED_LOOKUP: ResolvedCost = { class: 'r:post', usd: 0.045 };

function lookup(id: string, query: Query) {
  return (http: EndpointInvoker): Promise<PostsAnswer> =>
    http.send<PostsAnswer>({ method: 'GET', path: '/2/tweets', query: { ids: id, ...query } });
}

/** A recent quote post, a long one if there is any; the stable post when there is none. */
async function findPost(prober: Prober): Promise<string> {
  const found = await prober.probe('search for a post that quotes another', SEARCH, (http) =>
    http.send<PostsAnswer>({
      method: 'GET',
      path: '/2/tweets/search/recent',
      query: {
        query: 'nasa is:quote',
        max_results: '10',
        'tweet.fields': 'note_tweet,referenced_tweets',
      },
    }),
  );
  const posts = found.ok ? (found.value.data ?? []) : [];
  const chosen = posts.find((post) => post.note_tweet !== undefined) ?? posts[0];
  if (chosen?.id !== undefined) return chosen.id;
  prober.log('no quote post was found: the names it would show stay INCONCLUSIVE');
  return STABLE_POST_ID;
}

/** Whether the post, or an object expanded from it, came back. */
const firstPost = (outcome: ProbeOutcome<PostsAnswer>): Post =>
  (outcome.ok ? outcome.value.data?.[0] : undefined) ?? {};

const included = (outcome: ProbeOutcome<PostsAnswer>): string =>
  outcome.ok
    ? Object.entries(outcome.value.includes ?? {})
        .map(([kind, items]) => `${kind}=${String(items?.length ?? 0)}`)
        .join(' ') || 'none'
    : 'refused';

/**
 * The verdict on one name. `control` is whether the content is known to be there; without it a
 * missing field means nothing.
 */
function verdict(outcome: ProbeOutcome<unknown>, returned: boolean, control: boolean): string {
  if (!outcome.ok) return `REFUSED ${String(outcome.rejection.status)}`;
  if (returned) return 'HONOURED';
  return control ? 'ACCEPTED, NOT RETURNED' : 'INCONCLUSIVE — accepted, nothing to return';
}

/** The names of the long-post, reference, author and list-owner fields. 6 requests. */
export async function runNameProbes(prober: Prober): Promise<void> {
  const { log } = prober;
  const id = await findPost(prober);

  const older = await prober.probe(
    'post lookup with the older names',
    EXPANDED_LOOKUP,
    lookup(id, {
      'tweet.fields': 'note_tweet,referenced_tweets',
      expansions: 'referenced_tweets.id,referenced_tweets.id.author_id',
    }),
  );
  const newer = await prober.probe(
    'post lookup with the newer names',
    EXPANDED_LOOKUP,
    lookup(id, {
      'post.fields': 'note_post,referenced_posts',
      expansions: 'author_id,referenced_posts',
    }),
  );
  // On its own: with the author_id expansion the field comes back without being asked for.
  const author = await prober.probe(
    'post lookup with post.fields=author_id',
    { class: 'r:post' },
    lookup(id, { 'post.fields': 'author_id' }),
  );
  const nonsense = await prober.probe(
    'post lookup with a field that does not exist',
    { class: 'r:post' },
    lookup(id, { 'post.fields': 'x_mcp_no_such_field' }),
  );
  const list = await prober.probe('list lookup with owner_id', { class: 'r:list' }, (http) =>
    http.send<{ readonly data?: { readonly owner_id?: string } }>({
      method: 'GET',
      path: `/2/lists/${EXAMPLE_LIST_ID}`,
      query: { 'list.fields': 'owner_id' },
    }),
  );

  const before = firstPost(older);
  const after = firstPost(newer);
  const hasNote = before.note_tweet !== undefined;
  const hasReference = before.referenced_tweets !== undefined;
  // X may take the newer name and still answer under the older one, so both count as returned.
  const note = after.note_post ?? after.note_tweet;
  const reference = after.referenced_posts ?? after.referenced_tweets;
  log(`tweet.fields=note_tweet: ${verdict(older, hasNote, false)}`);
  log(`tweet.fields=referenced_tweets: ${verdict(older, hasReference, false)}`);
  log(`post.fields=note_post: ${verdict(newer, note !== undefined, hasNote)}`);
  log(`post.fields=referenced_posts: ${verdict(newer, reference !== undefined, hasReference)}`);
  log(`expanded objects: older names ${included(older)}; newer names ${included(newer)}`);
  // Every post has an author, so here a missing field always means something.
  const authored = firstPost(author).author_id !== undefined;
  log(`post.fields=author_id: ${verdict(author, authored, firstPost(author).id !== undefined)}`);

  const listed = list.ok ? list.value.data : undefined;
  const missingList = !list.ok && list.rejection.status === 404;
  log(
    `list.fields=owner_id: ${
      missingList
        ? 'INCONCLUSIVE — the example list was not found'
        : verdict(list, listed?.owner_id !== undefined, listed !== undefined)
    }`,
  );
  log(
    nonsense.ok
      ? 'unknown field values are ACCEPTED: above, only HONOURED proves that a name works'
      : 'unknown field values are REFUSED: a name that was accepted above is one X knows',
  );
}
