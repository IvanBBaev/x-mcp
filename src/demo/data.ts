// The canned data of demo mode (Q73, docs/07 DEMO-5). Everything here is invented. Two shapes
// keep it from ever naming something real: a handle is longer than the 15 characters X allows,
// and an id is above 2^63 - 1, the largest value X can assign. No media, no links.

import type { RawDmEvent, RawList, RawTweet, RawUser } from '../core/render.js';

/** Every demo id starts with this; `9900000000000000000` is larger than a signed 64-bit id. */
const id = (n: number): string => `9900000000000000${String(n).padStart(3, '0')}`;

export const DEMO_IDS = {
  me: id(1),
  newPost: id(190),
  article: id(191),
  newList: id(290),
  dmConversation: `${id(1)}-${id(2)}`,
  dmEvent: id(390),
  media: id(400),
  folder: id(500),
  news: id(600),
  project: id(700),
} as const;

const CREATED = '2026-01-05T09:00:00.000Z';

const user = (n: number, username: string, name: string, description: string): RawUser => ({
  id: id(n),
  username,
  name,
  description,
  verified: false,
  protected: false,
  created_at: CREATED,
  location: 'Demo data',
  public_metrics: {
    followers_count: 100 * n,
    following_count: 10 * n,
    tweet_count: 50 * n,
    listed_count: n,
  },
});

/** The first one is the demo account itself (`me`). */
export const DEMO_USERS: readonly [RawUser, ...RawUser[]] = [
  user(1, 'demo_account_alpha', 'Demo Alpha', 'The demo account. Not a real person.'),
  user(2, 'demo_account_bravo', 'Demo Bravo', 'Invented profile for demo mode.'),
  user(3, 'demo_account_charlie', 'Demo Charlie', 'Another invented profile for demo mode.'),
];

const post = (n: number, author: number, minute: number, text: string): RawTweet => ({
  id: id(n),
  text,
  created_at: `2026-01-06T10:${String(minute).padStart(2, '0')}:00.000Z`,
  author_id: id(author),
  public_metrics: {
    retweet_count: 2 * author,
    reply_count: author,
    like_count: 10 * author,
    quote_count: 1,
    bookmark_count: 3,
    impression_count: 1000 * author,
  },
});

/** Newest first, as X returns a timeline. */
export const DEMO_POSTS: readonly RawTweet[] = [
  post(104, 2, 40, 'Demo post: release notes read better when each line says what changed.'),
  post(103, 1, 30, 'Demo post: this text ships with x-mcp-ai and was never on X.'),
  post(102, 3, 20, 'Demo post: a small tool that does one thing is easy to trust.'),
  post(101, 1, 10, 'Demo post: hello from the demo account.'),
];

export const DEMO_LISTS: readonly RawList[] = [
  {
    id: id(201),
    name: 'Demo list',
    description: 'Invented list for demo mode.',
    private: false,
    member_count: 2,
    follower_count: 0,
    owner_id: DEMO_IDS.me,
  },
];

export const DEMO_DMS: readonly RawDmEvent[] = [
  {
    id: id(302),
    text: 'Demo message: sounds good, thanks.',
    sender_id: DEMO_IDS.me,
    created_at: '2026-01-06T11:05:00.000Z',
    dm_conversation_id: DEMO_IDS.dmConversation,
  },
  {
    id: id(301),
    text: 'Demo message: shall we try this on a test account first?',
    sender_id: id(2),
    created_at: '2026-01-06T11:00:00.000Z',
    dm_conversation_id: DEMO_IDS.dmConversation,
  },
];

export const DEMO_NEWS = {
  id: DEMO_IDS.news,
  name: 'Demo story',
  summary: 'An invented news story for demo mode.',
  hook: 'Nothing here happened.',
  category: 'Demo',
  updated_at: '2026-01-06T12:00:00.000Z',
  cluster_posts_results: [{ post_id: id(104) }],
} as const;

/** Two hourly buckets whose sum is the number of demo posts. */
export const DEMO_COUNTS = [
  { start: '2026-01-06T10:00:00.000Z', end: '2026-01-06T11:00:00.000Z', tweet_count: 4 },
  { start: '2026-01-06T11:00:00.000Z', end: '2026-01-06T12:00:00.000Z', tweet_count: 0 },
] as const;

export const DEMO_USAGE = {
  project_id: DEMO_IDS.project,
  project_usage: 42,
  project_cap: 10_000,
  cap_reset_day: 1,
  daily_project_usage: {
    project_id: DEMO_IDS.project,
    usage: [{ date: '2026-01-06T00:00:00.000Z', usage: 42 }],
  },
  daily_client_app_usage: [],
} as const;
