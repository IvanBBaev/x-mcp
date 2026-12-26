// The URL rule (`X_MCP_URL_POSTS=refuse`, docs/07 URLP-*): no post, thread or Article draft
// whose text carries a URL. X prices a post with a URL at $0.20 instead of $0.015 (COST-4).
//
// `outbound.urls` is the detection that sets that price, so the rule and the quote never
// disagree. The tools are listed by name because other tools declare URLs too (list text, media
// alt text, bookmark folder names, DMs), and a URL does not change the price of those calls.

import { policyError } from '../errors.js';
import type { WriteGuardFactory } from './guard.js';

const POST_TOOLS: ReadonlySet<string> = new Set([
  'x_post_create',
  'x_thread_create',
  'x_article_draft_create',
]);

export const urlPostsGuard: WriteGuardFactory = ({ config }) =>
  config.urlPosts !== 'refuse'
    ? undefined
    : {
        id: 'url-posts',
        applies: (tool) => POST_TOOLS.has(tool.name),
        check: (_tool, _input, facts) =>
          (facts.outbound?.urls.length ?? 0) > 0
            ? policyError(
                'The operator set this server to refuse posts that carry a link, and the text has ' +
                  'a URL or a word shaped like a domain. A text without one is accepted.',
              )
            : undefined,
      };
